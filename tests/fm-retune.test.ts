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

async function simulatedFm(t: TestContext) {
  // Allow the server modules in Node without loading a real device or capture store.
  const loader = Module as typeof Module & { _load: (id: string, parent: unknown, main: boolean) => unknown };
  const load = loader._load;
  t.mock.method(loader, "_load", function (this: typeof Module, id: string, parent: unknown, main: boolean) {
    return id === "server-only" ? {} : load.call(this, id, parent, main);
  });
  const { hackrfService } = await import("@/server/hackrf");
  const { FmSession } = await import("@/server/radio/fm-session");
  assert.equal(hackrfService.getStatus().product, "HackRF Simulator");
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const events = new RadioEventBus();
  const fm = new FmSession({ kind: "fm", module: "fm", station: first,
    controls: { lna: 16, vga: 12, audioGain: 2 } }, new RadioSessionStore(), events);
  const stderr = new PassThrough();
  t.after(async () => { stderr.destroy(); await fm.stop(); });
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
  return { fm, current, reject, confirm, streamId, errors, hardware: () => hackrfService.getStatus().activeStream };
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
