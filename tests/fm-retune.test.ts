import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, test, type TestContext } from "node:test";

import type { RadioSessionEvent } from "@/lib/radio-session";
import { RadioEventBus } from "@/server/radio/event-bus";
import { RadioSessionStore } from "@/server/radio/session-store";

const dir = mkdtempSync(path.join(tmpdir(), "fm-retune-"));
process.env.HACKRF_WEBUI_DB_PATH = path.join(dir, "receiver.sqlite");
process.env.HACKRF_WEBUI_CAPTURE_ROOT = path.join(dir, "captures");
process.env.HACKRF_WEBUI_SIMULATOR = "1";
process.env.HACKRF_WEBUI_SKIP_AI = "1";
after(() => rmSync(dir, { recursive: true, force: true }));

const first = { id: "first", name: "First", freqMhz: 99.9 };
const next = { id: "next", name: "Next", freqMhz: 100.5 };

async function simulatedFm(t: TestContext, beforeStart?: (service: typeof import("@/server/hackrf").hackrfService) => Promise<void>) {
  // Allow the server modules in Node without loading a real device or capture store.
  const loader = Module as typeof Module & { _load: (id: string, parent: unknown, main: boolean) => unknown };
  const load = loader._load;
  t.mock.method(loader, "_load", function (this: typeof Module, id: string, parent: unknown, main: boolean) {
    return id === "server-only" ? {} : load.call(this, id, parent, main);
  });
  const { hackrfService } = await import("@/server/hackrf");
  const { FmSession } = await import("@/server/radio/fm-session");
  assert.equal(hackrfService.getStatus().product, "HackRF Simulator");
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const events = new RadioEventBus();
  const fm = new FmSession({ kind: "fm", module: "fm", station: first,
    controls: { lna: 16, vga: 12, audioGain: 2 } }, new RadioSessionStore(), events);
  const stderr = new PassThrough();
  t.after(async () => { stderr.destroy(); await fm.stop(); });
  await beforeStart?.(hackrfService);
  await fm.start();
  const current = () => {
    const snapshot = fm.getSnapshot();
    assert.equal(snapshot.kind, "fm");
    return snapshot;
  };
  const streamId = current().streamId;
  assert.ok(streamId);
  // Exercise the real native line parser with a virtual stream and no USB access.
  hackrfService["attachTelemetry"](stderr, streamId);
  const reject = (freq: number) => stderr.write(`RETUNE_FAILED target=${freq.toFixed(6)} MHz error=HACKRF_ERROR_OTHER\n`);
  const confirm = (freq: number) => stderr.write(`RETUNED target=${freq.toFixed(6)} MHz tuned=${freq.toFixed(6)} MHz\n`);
  const errors: RadioSessionEvent[] = [];
  events.subscribe(fm.id, (event) => { if (event.type === "session-error") errors.push(event); });
  return { fm, current, reject, confirm, streamId, errors, stderr, hardware: () => hackrfService.getStatus().activeStream };
}

test("rejected FM retune restores playback on the same stream and allows the same target again", async (t) => {
  const { fm, current, reject, confirm, streamId, errors, hardware } = await simulatedFm(t);
  await fm.update({ station: next });
  reject(101.3); // A stale native failure must not end the current retune.
  t.mock.timers.tick(300);
  assert.equal(current().state, "tuning");
  assert.deepEqual(current().pendingStation, next);
  assert.equal(errors.length, 0);
  reject(next.freqMhz);
  t.mock.timers.tick(600);
  assert.equal(hardware()?.freqHz, 99_900_000);
  assert.equal(current().pendingStation, null);
  assert.deepEqual(current().activeStation, first);
  assert.equal(current().state, "active");
  assert.equal(current().streamId, streamId);
  assert.ok(current().audioAvailable);
  assert.equal(current().lastError, null);
  assert.equal(errors.length, 1);
  assert.match(errors[0].snapshot.message, /100\.5.*99\.9/);
  const audio = fm.createAudioStream().getReader();
  t.mock.timers.tick(300);
  assert.ok((await audio.read()).value?.length);
  await audio.cancel();
  await fm.update({ station: next });
  assert.equal(hardware()?.pendingFreqHz, 100_500_000);
  confirm(next.freqMhz);
  t.mock.timers.tick(300);
  assert.deepEqual(current().activeStation, next);
  assert.equal(current().pendingStation, null);
  assert.equal(current().streamId, streamId);
  assert.equal(errors.length, 1);
});

test("recent FM writes follow native confirmation and skip every seek ID including the same-Hz final tune", async (t) => {
  const { fm, current, reject, confirm } = await simulatedFm(t, async () => {
    const { sqliteDb } = await import("@/server/db/client");
    const table = sqliteDb.prepare("SELECT name FROM sqlite_master WHERE name = 'station_recents'").get();
    assert.ok(table, "recent tune storage is missing");
    sqliteDb.exec("DELETE FROM station_recents");
  });
  const { sqliteDb } = await import("@/server/db/client");
  const recents = () => sqliteDb.prepare("SELECT source_id AS id FROM station_recents ORDER BY sequence DESC").all().map((row) => (row as { id: string }).id);
  assert.deepEqual(recents(), [first.id]);
  await fm.update({ station: next });
  assert.deepEqual(recents(), [first.id]);
  reject(next.freqMhz);
  t.mock.timers.tick(300);
  assert.deepEqual(recents(), [first.id]);
  for (const id of ["seek:sample-987", "seek:any-prefix-suffix"]) {
    await fm.update({ station: { ...next, id, name: "Probe" } });
    confirm(next.freqMhz);
    t.mock.timers.tick(300);
    assert.equal(current().activeStation?.id, id);
    assert.deepEqual(recents(), [first.id]);
  }
  await fm.update({ station: next });
  confirm(next.freqMhz);
  t.mock.timers.tick(300);
  assert.deepEqual(recents(), [next.id, first.id]);
  t.mock.timers.tick(1500);
  assert.deepEqual(recents(), [next.id, first.id]);
});

test("FM startup without received samples never enters recents until telemetry confirms it", async (t) => {
  let samples = false;
  const { current } = await simulatedFm(t, async (service) => {
    const { sqliteDb } = await import("@/server/db/client");
    sqliteDb.exec("DELETE FROM station_recents");
    const original = service.getStatus.bind(service);
    t.mock.method(service, "getStatus", () => {
      const status = original();
      return !samples && status.activeStream ? { ...status, activeStream: { ...status.activeStream, telemetry: null } } : status;
    });
  });
  const { sqliteDb } = await import("@/server/db/client");
  const rows = () => sqliteDb.prepare("SELECT source_id AS id FROM station_recents").all();
  assert.equal(current().state, "active");
  assert.deepEqual(rows(), []);
  samples = true;
  t.mock.timers.tick(300);
  assert.deepEqual(rows(), [{ id: first.id }]);
});

test("identical FM retry before the next telemetry poll reaches the receiver", async (t) => {
  const { fm, reject, hardware } = await simulatedFm(t);
  await fm.update({ station: next });
  reject(next.freqMhz);
  await fm.update({ station: next });
  assert.equal(hardware()?.pendingFreqHz, 100_500_000);
});

test("back-to-back FM retunes roll back to the last acknowledged station, not the last poll", async (t) => {
  const { fm, current, confirm, reject, streamId } = await simulatedFm(t);
  await fm.update({ station: next });
  confirm(next.freqMhz);
  await fm.update({ station: { id: "third", name: "Third", freqMhz: 101.3 } });
  reject(101.3);
  t.mock.timers.tick(300);
  assert.deepEqual(current().activeStation, next);
  assert.equal(current().pendingStation, null);
  assert.equal(current().streamId, streamId);
});

test("same-frequency presets keep the old identity if the label change is rejected", async (t) => {
  const { fm, current, reject, confirm, streamId } = await simulatedFm(t);
  const alias = { id: "alias", name: "Other programme", freqMhz: first.freqMhz };
  await fm.update({ station: alias });
  reject(alias.freqMhz);
  t.mock.timers.tick(300);
  assert.deepEqual(current().activeStation, first);
  assert.equal(current().pendingStation, null);
  await fm.update({ station: alias });
  confirm(alias.freqMhz);
  t.mock.timers.tick(300);
  assert.deepEqual(current().activeStation, alias);
  assert.equal(current().streamId, streamId);
});
// Exercise the actual native command/acknowledgement branch for just the
// synchronous write. Leave stream startup, polling and teardown on the simulator.
async function nativeCommands(t: TestContext) {
  const fixture = await simulatedFm(t);
  const { hackrfService } = await import("@/server/hackrf");
  const stdin = new PassThrough();
  function withCommandPipe(send: () => boolean) {
    const stream = hackrfService["activeStream"];
    assert.equal(stream?.source, "simulator");
    Object.assign(stream, { source: "native", hackrf: { stdin } });
    try { return send(); }
    finally { Object.assign(stream, { source: "simulator" }); }
  }
  const retune = hackrfService.retune.bind(hackrfService);
  const resume = hackrfService.resumeWfmAudio.bind(hackrfService);
  t.mock.method(hackrfService, "retune", (...args: Parameters<typeof retune>) => withCommandPipe(() => retune(...args)));
  t.mock.method(hackrfService, "resumeWfmAudio", (...args: Parameters<typeof resume>) => withCommandPipe(() => resume(...args)));
  return { ...fixture, stdin };
}

test("native FM never treats elapsed time as a positive retune acknowledgement", async (t) => {
  const { fm, current, reject, confirm, streamId, hardware, stdin, errors } = await nativeCommands(t);
  await fm.update({ station: next });
  assert.equal(stdin.read().toString(), "FREQ 100500000\n");
  t.mock.timers.tick(1_200);
  assert.equal(hardware()?.pendingFreqHz, 100_500_000);
  assert.deepEqual(current().activeStation, first);
  assert.equal(current().state, "tuning");
  reject(next.freqMhz);
  t.mock.timers.tick(300);
  assert.equal(current().pendingStation, null);
  assert.deepEqual(current().activeStation, first);
  assert.equal(current().streamId, streamId);
  assert.equal(errors.length, 1);
  await fm.update({ station: next });
  assert.equal(stdin.read().toString(), "FREQ 100500000\n");
  t.mock.timers.tick(1_200);
  assert.deepEqual(current().activeStation, first);
  confirm(next.freqMhz);
  t.mock.timers.tick(300);
  assert.deepEqual(current().activeStation, next);
  assert.equal(current().pendingStation, null);
  assert.equal(current().streamId, streamId);
});

for (const outcome of ["success", "rejection", "retry"] as const) {
  test(`unconfirmed FM tuning stays explicit and can recover by ${outcome}`, async (t) => {
    const { fm, current, confirm, reject, streamId, hardware, errors } = await nativeCommands(t);
    await fm.update({ station: next });
    t.mock.timers.tick(6_000);
    assert.equal(current().state, "error");
    assert.match(current().lastError ?? "", /not confirmed/i);
    assert.equal(current().audioAvailable, false);
    assert.deepEqual(current().activeStation, first);
    assert.deepEqual(current().pendingStation, next);
    assert.equal(hardware()?.pendingFreqHz, 100_500_000);
    assert.equal(errors.length, 1);
    if (outcome === "retry") {
      await fm.update({ station: next });
      assert.notEqual(current().streamId, streamId);
      reject(next.freqMhz); // The prior stream cannot settle its replacement.
    } else {
      if (outcome === "success") confirm(next.freqMhz);
      else reject(next.freqMhz);
      assert.equal(current().streamId, streamId);
    }
    t.mock.timers.tick(600);
    assert.equal(current().state, "active");
    assert.equal(current().lastError, null);
    assert.deepEqual(current().activeStation, outcome === "rejection" ? first : next);
    assert.equal(current().pendingStation, null);
    assert.equal(current().audioAvailable, true);
  });
}

test("FM simulator still completes a retune without native stderr", async (t) => {
  const { fm, current } = await simulatedFm(t);
  await fm.update({ station: next });
  t.mock.timers.tick(900);
  assert.equal(current().pendingStation, null);
  assert.deepEqual(current().activeStation, next);
});

test("raw ADC counters are optional and cannot be carried across retune", async (t) => {
  const { fm, hardware, stderr, confirm } = await simulatedFm(t);
  stderr.write("LEVEL rms=0.1 peak=2 rf=12.8 clipped=3 samples=420000\n");
  assert.equal(hardware()?.telemetry?.clipped, 3);
  assert.equal(hardware()?.telemetry?.samples, 420000);
  await fm.update({ station: next });
  stderr.write("LEVEL rms=0.1 peak=2 rf=12.8 clipped=9 samples=420000\n");
  confirm(next.freqMhz);
  assert.equal(hardware()?.telemetry, null);
  stderr.write("LEVEL rms=0.1 peak=2 rf=12.8\n");
  assert.equal(hardware()?.telemetry?.clipped, undefined);
});

// Node's MockTimers advances Date once per tick, including all callbacks
// it flushes. Preserve separate report timestamps and native ACK deadlines.
function stepClock(t: TestContext, ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 100) t.mock.timers.tick(100);
}

test("FM seek confirms a persistent signal, preserves stream and keeps only a final station", async (t) => {
  const { fm, current, streamId } = await simulatedFm(t);
  stepClock(t, 900);
  await fm.update({ seek: 1 });
  assert.equal(current().seeking, 1);
  assert.equal(current().audioAvailable, false);
  stepClock(t, 2400);
  assert.equal(current().seeking, null);
  assert.equal(current().activeStation?.freqMhz, 100.5);
  assert.equal(current().streamId, streamId);
  assert.equal(current().audioAvailable, true);
  await fm.update({ seek: -1 });
  stepClock(t, 2400);
  assert.equal(current().activeStation?.freqMhz, 99.9);
});

test("cancel before seeking is a no-op on RF; a user tune supersedes a pending search", async (t) => {
  const { fm, current, hardware } = await simulatedFm(t);
  await fm.update({ seek: 1 });
  await fm.update({ seek: 0 });
  stepClock(t, 1800);
  assert.deepEqual(current().activeStation, first);
  assert.equal(hardware()?.freqHz, 99_900_000);
  await fm.update({ seek: -1 });
  await fm.update({ station: next });
  stepClock(t, 2400);
  assert.deepEqual(current().activeStation, next);
  assert.equal(current().seeking, null);
});

test("no native write when a search is cancelled before the first hop", async (t) => {
  const { fm, stdin, current } = await nativeCommands(t);
  await fm.update({ seek: 1 });
  await fm.update({ seek: 0 });
  assert.equal(stdin.read(), null);
  assert.equal(current().audioAvailable, true);
});

test("a closed control pipe cannot publish a muted selection as playing", async (t) => {
  const { fm, stdin, current, confirm } = await nativeCommands(t);
  const { sqliteDb } = await import("@/server/db/client");
  sqliteDb.exec("DELETE FROM station_recents");
  await fm.update({ seek: 1 });
  stepClock(t, 1800);
  assert.equal(stdin.read().toString(), "SEEK 100500000\n");
  stdin.end();
  confirm(100.5);
  stepClock(t, 900);
  assert.equal(current().state, "error");
  assert.equal(current().audioAvailable, false);
  assert.deepEqual(sqliteDb.prepare("SELECT source_id FROM station_recents").all(), []);
  await fm.update({ station: first });
  stepClock(t, 900);
  assert.deepEqual(current().activeStation, first);
  assert.equal(current().audioAvailable, true);
});

test("cancel during a probe waits for acknowledgement, restores origin and ignores stale frames", async (t) => {
  const { fm, current, hardware, confirm, stdin } = await nativeCommands(t);
  const { hackrfService } = await import("@/server/hackrf");
  t.mock.method(hackrfService, "getSpectrumFeed", () => ({ frame: null, owner: "audio", stream: null, state: "waiting", message: "" }));
  await fm.update({ seek: 1 });
  stepClock(t, 2100);
  const probe = hardware()?.pendingFreqHz;
  assert.ok(probe && probe > 99_900_000);
  assert.ok(current().pendingStation?.id.startsWith("seek:"));
  await fm.update({ seek: 0 });
  assert.equal(stdin.read().toString(), `SEEK ${probe}\n`);
  confirm(probe / 1e6);
  stepClock(t, 600);
  assert.equal(hardware()?.pendingFreqHz, 99_900_000);
  confirm(99.9);
  stepClock(t, 1200);
  assert.equal(current().seeking, null);
  assert.deepEqual(current().activeStation, first);
  assert.equal(current().audioAvailable, true);
});

test("a missing ACK ends automatic seek without further RF writes and allows explicit retry", async (t) => {
  const { fm, current, stdin } = await nativeCommands(t);
  await fm.update({ seek: 1 });
  stepClock(t, 9000);
  assert.equal(current().state, "error");
  assert.equal(current().seeking, null);
  assert.equal(stdin.read().toString().trim().split("\n").length, 1);
  await fm.update({ station: first });
  assert.equal(current().state, "active");
});

async function cancelSelection(t: TestContext) {
  const receiver = await nativeCommands(t);
  const { sqliteDb } = await import("@/server/db/client");
  sqliteDb.exec("DELETE FROM station_recents");
  const recents = () => sqliteDb.prepare("SELECT source_id AS id FROM station_recents ORDER BY sequence DESC").all();
  await receiver.fm.update({ seek: 1 });
  stepClock(t, 1800);
  assert.equal(receiver.current().pendingStation?.id, "dial:100500000");
  assert.equal(receiver.stdin.read().toString(), "SEEK 100500000\n");
  await receiver.fm.update({ seek: 0 });
  stepClock(t, 6000);
  assert.equal(receiver.current().state, "error");
  assert.equal(receiver.current().seeking, null);
  assert.equal(receiver.current().audioAvailable, false);
  assert.equal(receiver.stdin.read(), null);
  return { ...receiver, recents };
}

test("cancelled final FM selection survives timeout and late ACK without playing or saving the target", async (t) => {
  const { current, confirm, stdin, recents, streamId } = await cancelSelection(t);
  confirm(100.5);
  stepClock(t, 300);
  assert.equal(current().audioAvailable, false);
  assert.deepEqual(recents(), []);
  assert.equal(stdin.read().toString(), "SEEK 99900000\n");
  assert.deepEqual(current().pendingStation, first);
  stepClock(t, 6000); // Even a delayed restoration is not a new listening choice.
  assert.equal(current().state, "error");
  confirm(99.9);
  stepClock(t, 600);
  assert.equal(current().streamId, streamId);
  assert.equal(current().audioAvailable, true);
  assert.deepEqual(current().activeStation, first);
  assert.deepEqual(recents(), []);
});

test("cancelled final FM selection with an ACK between ticks cannot pollute a manual retry", async (t) => {
  const { fm, confirm, current, recents, stdin, streamId } = await cancelSelection(t);
  confirm(100.5);
  await fm.update({ station: { ...next, freqMhz: 101.3 } });
  stepClock(t, 900);
  assert.notEqual(current().streamId, streamId);
  assert.equal(current().activeStation?.freqMhz, 101.3);
  assert.deepEqual(recents(), [{ id: next.id }]);
  assert.equal(stdin.read(), null);
});

test("cancelled final FM selection stays silent if restoring the origin is rejected", async (t) => {
  const { fm, confirm, reject, current, recents } = await cancelSelection(t);
  confirm(100.5);
  stepClock(t, 300);
  reject(99.9);
  stepClock(t, 900);
  assert.equal(current().audioAvailable, false);
  assert.equal(current().state, "error");
  assert.match(current().lastError ?? "", /restore/i);
  assert.deepEqual(recents(), []);
  await fm.update({ station: first });
  stepClock(t, 900);
  assert.equal(current().audioAvailable, true);
  assert.deepEqual(current().activeStation, first);
});

test("cancelled final FM selection with a late rejection already on the origin resumes without a retune", async (t) => {
  const { current, reject, stdin, recents } = await cancelSelection(t);
  reject(100.5);
  stepClock(t, 600);
  assert.equal(current().audioAvailable, true);
  assert.deepEqual(current().activeStation, first);
  assert.equal(stdin.read().toString(), "LISTEN 99900000\n");
  assert.equal(stdin.read(), null);
  assert.deepEqual(recents(), []);
});

for (const stage of ["probe", "selection", "cancel after timeout"] as const) {
  test(`expired FM seek restores its origin on late ACK: ${stage}`, async (t) => {
    const { fm, current, confirm, stdin, hardware, streamId } = await nativeCommands(t);
    const { sqliteDb } = await import("@/server/db/client");
    const { hackrfService } = await import("@/server/hackrf");
    if (stage === "probe") t.mock.method(hackrfService, "getSpectrumFeed", () => ({
      frame: null, owner: "audio", stream: null, state: "waiting", message: "",
    }));
    sqliteDb.exec("DELETE FROM station_recents");
    const recents = () => sqliteDb.prepare("SELECT source_id AS id FROM station_recents").all();
    await fm.update({ seek: 1 });
    stepClock(t, 7800);
    assert.equal(current().state, "error");
    assert.equal(current().audioAvailable, false);
    const target = stage === "probe" ? 101_100_000 : 100_500_000;
    assert.equal(hardware()?.pendingFreqHz, target);
    assert.equal(stdin.read().toString(), `SEEK ${target}\n`);
    if (stage === "cancel after timeout") await fm.update({ seek: 0 });
    assert.equal(stdin.read(), null);
    confirm(target / 1e6);
    stepClock(t, 300);
    assert.deepEqual(recents(), []);
    assert.equal(current().audioAvailable, false);
    assert.deepEqual(current().pendingStation, first);
    assert.equal(stdin.read().toString(), "SEEK 99900000\n");
    confirm(first.freqMhz);
    stepClock(t, 2100);
    assert.equal(current().streamId, streamId);
    assert.equal(current().audioAvailable, true);
    assert.deepEqual(current().activeStation, first);
    assert.equal(current().seeking, null);
    assert.equal(stdin.read().toString(), "LISTEN 99900000\n");
    assert.equal(stdin.read(), null);
    assert.deepEqual(recents(), []);
  });
}

test("expired FM seek cannot promote a cancelled frequency through a gain-only update", async (t) => {
  const { fm, confirm, reject, current, stdin, recents, streamId } = await cancelSelection(t);
  confirm(100.5);
  stepClock(t, 300);
  assert.equal(stdin.read().toString(), "SEEK 99900000\n");
  reject(99.9);
  stepClock(t, 600);
  const controls = { ...current().controls, lna: 32 };
  await assert.rejects(fm.update({ controls }), /station/i);
  stepClock(t, 600);
  assert.equal(current().state, "error");
  assert.equal(current().audioAvailable, false);
  assert.equal(current().streamId, streamId);
  assert.equal(current().controls.lna, 16);
  assert.deepEqual(recents(), []);
  await fm.update({ station: first, controls });
  stepClock(t, 600);
  assert.equal(current().controls.lna, 32);
  assert.deepEqual(current().activeStation, first);
  assert.equal(current().audioAvailable, true);
  assert.deepEqual(recents(), [{ id: first.id }]);
});

test("FM search silences an existing audio GET through probe, cancellation and restoration without SSE", async (t) => {
  const { fm, confirm, current, hardware } = await nativeCommands(t);
  const { hackrfService } = await import("@/server/hackrf");
  const { radioSupervisor } = await import("@/server/radio/supervisor");
  const { GET } = await import("@/app/api/radio/sessions/[sessionId]/audio/route");
  const { NextRequest } = await import("next/server");
  t.mock.method(radioSupervisor, "getManagedSession", (id: string) => id === fm.id ? fm : null);
  t.mock.method(hackrfService, "getSpectrumFeed", () => ({
    frame: null, owner: "audio", stream: null, state: "waiting", message: "",
  }));
  const request = new NextRequest(`http://127.0.0.1/api/radio/sessions/${fm.id}/audio`);
  const response = await GET(request, { params: Promise.resolve({ sessionId: fm.id }) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/mpeg");
  const reader = response.body!.getReader();
  t.after(() => reader.cancel());
  // Flush pending stream reads before moving the fake clock again. There is
  // no subscriber to the state feed: the server itself must gate the bytes.
  const pump = async (ms: number) => {
    stepClock(t, ms);
    await new Promise<void>((done) => setImmediate(done));
  };
  await pump(100);
  assert.ok((await reader.read()).value?.length);
  await fm.update({ seek: 1 });
  let delivered = false;
  const packet = reader.read().then((chunk) => { delivered = true; return chunk; });
  await pump(1800);
  assert.equal(hardware()?.pendingFreqHz, 101_100_000);
  confirm(101.1);
  await pump(600);
  assert.equal(current().activeStation?.freqMhz, 101.1);
  assert.equal(delivered, false, "the open GET received audio while seeking");
  await fm.update({ seek: 0 });
  await pump(6000);
  assert.equal(current().state, "error");
  assert.equal(hardware()?.pendingFreqHz, 99_900_000);
  assert.equal(delivered, false, "the open GET received audio before the restore ACK");
  confirm(99.9);
  await pump(300);
  await pump(300);
  assert.deepEqual(current().activeStation, first);
  assert.equal(delivered, true);
  assert.ok((await packet).value?.length);
});


test("an unsent FM search hop cannot leave an intermediate probe audible", async (t) => {
  const { fm, confirm, hardware, current, stdin } = await nativeCommands(t);
  const { hackrfService } = await import("@/server/hackrf");
  t.mock.method(hackrfService, "getSpectrumFeed", () => ({ frame: null, owner: "audio", stream: null, state: "waiting", message: "" }));
  await fm.update({ seek: 1 });
  stepClock(t, 1800);
  assert.equal(stdin.read().toString(), "SEEK 101100000\n");
  confirm(101.1);
  stepClock(t, 300);
  assert.equal(hardware()?.freqHz, 101_100_000);
  stdin.end(); // Native command pipe closed after settling on the probe.
  stepClock(t, 2400);
  assert.equal(current().audioAvailable, false);
  assert.equal(current().state, "error");
  assert.equal(stdin.read(), null);
  await fm.update({ station: first });
  stepClock(t, 600);
  assert.equal(current().audioAvailable, true);
  assert.deepEqual(current().activeStation, first);
});

test("an explicit station superseding a settled probe cannot roll back to search audio", async (t) => {
  const { fm, current, confirm, reject, streamId } = await nativeCommands(t);
  const { hackrfService } = await import("@/server/hackrf");
  t.mock.method(hackrfService, "getSpectrumFeed", () => ({ frame: null, owner: "audio", stream: null, state: "waiting", message: "" }));
  await fm.update({ seek: 1 });
  stepClock(t, 1800);
  confirm(101.1);
  stepClock(t, 300);
  assert.ok(current().activeStation?.id.startsWith("seek:"));
  await fm.update({ station: next });
  reject(next.freqMhz);
  stepClock(t, 600);
  assert.notEqual(current().streamId, streamId);
  assert.deepEqual(current().activeStation, next);
  assert.equal(current().audioAvailable, true);
});


test("a delayed FM restore replaces the retry prompt with a confirmed return", async (t) => {
  const { current, confirm, recents } = await cancelSelection(t);
  confirm(100.5);
  stepClock(t, 6000);
  assert.equal(current().state, "error");
  assert.equal(current().audioAvailable, false);
  assert.match(current().lastError ?? "", /retry/i);
  confirm(first.freqMhz);
  stepClock(t, 900);
  assert.equal(current().state, "active");
  assert.equal(current().lastError, null);
  assert.match(current().seekMessage ?? "", /returned to 99\.9/i);
  assert.doesNotMatch(current().seekMessage ?? "", /retry/i);
  assert.deepEqual(recents(), []);
});


test("no signal scan is finite and returns to the original frequency", async (t) => {
  const { fm, current } = await simulatedFm(t);
  const { hackrfService } = await import("@/server/hackrf");
  t.mock.method(hackrfService, "getSpectrumFeed", () => ({ frame: null, owner: "audio", stream: null, state: "waiting", message: "" }));
  await fm.update({ seek: -1 });
  stepClock(t, 40_000);
  assert.equal(current().seeking, null);
  assert.deepEqual(current().activeStation, first);
  assert.equal(current().audioAvailable, true);
  assert.match(current().seekMessage ?? "", /no signal/i);
});

test("cancelling while a second probe fails restores the confirmed origin, not the last probe", async (t) => {
  const { fm, current, hardware, reject, confirm } = await nativeCommands(t);
  const { hackrfService } = await import("@/server/hackrf");
  t.mock.method(hackrfService, "getSpectrumFeed", () => ({ frame: null, owner: "audio", stream: null, state: "waiting", message: "" }));
  await fm.update({ seek: 1 });
  stepClock(t, 1800);
  confirm(hardware()!.pendingFreqHz! / 1e6);
  stepClock(t, 2100);
  const secondProbe = hardware()?.pendingFreqHz;
  assert.ok(secondProbe && secondProbe > 101_100_000);
  await fm.update({ seek: 0 });
  reject(secondProbe / 1e6);
  stepClock(t, 300);
  assert.equal(hardware()?.pendingFreqHz, 99_900_000);
  confirm(99.9);
  stepClock(t, 300);
  assert.equal(current().seeking, null);
  assert.deepEqual(current().activeStation, first);
});
