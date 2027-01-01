import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { FmSessionSnapshot } from "@/lib/radio-session";
import type { StreamSessionSnapshot } from "@/lib/types";
import type { SystemStatus } from "@/lib/system-status";

const now = Date.parse("2026-03-16T08:00:00Z");
const stamp = new Date(now).toISOString();
const station = { name: "sensitive label", id: "sensitive-id", freqMhz: 99.9 };
const controls = { lna: 24, vga: 20, audioGain: 1 };
const level = { rms: 0.1, peak: 0.8, rf: 16, samples: 100, clipped: 2, updatedAt: stamp };
const stream: StreamSessionSnapshot = { ...controls, id: "secret-stream", label: "secret", freqHz: 99_900_000,
  phase: "running", phaseSince: new Date(now - 1000).toISOString(), startedAt: stamp, demodMode: "wfm",
  pendingFreqHz: null, pendingLabel: null, telemetry: level };
const fm: FmSessionSnapshot = {
  kind: "fm", module: "fm", state: "active", startedAt: stamp, updatedAt: stamp, controls,
  id: "sensitive-session", activeStation: station, pendingStation: null, audioAvailable: true, streamId: stream.id,
  lastError: null, message: "sensitive message", telemetry: level,
  spectrum: { centerFreqHz: 99_900_000, updatedAt: stamp, spanHz: 2_000_000, peakIndex: 64,
    bins: Array.from({ length: 128 }, (_, i) => Math.abs(i - 64) < 4 ? .93 : .49) },
  rds: { freqHz: 99_900_000, updatedAt: stamp, pi: "ABBA", ps: "private", radioText: "secret song",
    pty: 0, ptyLabel: "", alternativeFrequenciesHz: [], artist: null, title: null },
};

async function statusModule() {
  assert.ok(existsSync("src/server/system-status.ts"), "status needs a passive receiver projection");
  return import("@/server/system-status");
}

test("confirmed FM reports quality and RDS state, never labels, programme data or IDs", async () => {
  const { receiverActivity } = await statusModule();
  const activity = receiverActivity(fm, stream, now);
  assert.equal(activity.rds, "decoded");
  assert.equal(activity.freqHz, stream.freqHz);
  assert.equal(activity.lna, 24);
  assert.equal(activity.clipRate, .02);
  assert.ok(activity.snrDb && activity.snrDb > 10);
  assert.ok(activity.levelDbfs && activity.levelDbfs < 0);
  assert.doesNotMatch(JSON.stringify(activity), /ABBA|secret|sensitive|private/);
  const stale = receiverActivity(fm, stream, now + 60_000);
  assert.equal(stale.snrDb, null);
  assert.equal(stale.levelDbfs, null);
  assert.equal(stale.clipRate, null);
  assert.notEqual(stale.rds, "decoded");
});

test("survey, lost ownership, retunes and errors cannot report the previous carrier as live", async () => {
  const { receiverActivity } = await statusModule();
  const scan = { id: "private", stage: "verify" as const, index: 1, total: 3, found: 0,
    cancelling: false, freqHz: 88_000_000, originHz: stream.freqHz };
  for (const status of [receiverActivity({ ...fm, scan }, stream, now),
    receiverActivity(fm, { ...stream, id: "other" }, now), receiverActivity(fm, null, now),
    receiverActivity(fm, { ...stream, phase: "retuning" }, now), receiverActivity({ ...fm, seeking: 1 }, stream, now),
    receiverActivity({ ...fm, state: "error" }, stream, now)]) {
    assert.equal(status.levelDbfs, null);
    assert.equal(status.clipRate, null);
    assert.equal(status.snrDb, null);
    assert.equal(status.rds, "paused");
    assert.equal(status.freqHz, null);
  }
});

function isolate(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "system-status-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const loader = Module as typeof Module & { _load: (id: string, parent: unknown, isMain: boolean) => unknown };
  const load = loader._load;
  t.mock.method(loader, "_load", (id: string, parent: unknown, isMain: boolean) =>
    id === "server-only" ? {} : load.call(loader, id, parent, isMain));
  for (const [k,v] of Object.entries({ HACKRF_WEBUI_DB_PATH: path.join(dir, "app.sqlite"),
    HACKRF_WEBUI_CAPTURE_ROOT: path.join(dir, "captures"), HACKRF_WEBUI_SIMULATOR: "1", HACKRF_WEBUI_SKIP_AI: "1",
    HACKRF_WEBUI_REPLAY: "1", HACKRF_WEBUI_TOKEN: "", NEXT_PUBLIC_HACKRF_WEBUI_TOKEN: "" })) {
    const before = process.env[k];
    process.env[k] = v;
    t.after(() => { if (before === undefined) delete process.env[k]; else process.env[k] = before; });
  }
}

test("status GET protects telemetry, counts real connections, reads scoped events and never opens hardware", async (t) => {
  isolate(t);
  assert.ok(existsSync("src/app/api/runtime/status/route.ts"), "status route is missing");
  const { GET } = await import("@/app/api/runtime/status/route");
  const { GET: events } = await import("@/app/api/radio/sessions/[sessionId]/events/route");
  const { radioSupervisor } = await import("@/server/radio/supervisor");
  const { hackrfService } = await import("@/server/hackrf");
  const { sqliteDb } = await import("@/server/db/client");
  const hardware = t.mock.method(hackrfService, "getStatus");
  const req = (host = "127.0.0.1", signal?: AbortSignal) => new Request(`http://${host}/api/runtime/status`, { signal }) as Parameters<typeof events>[0];
  assert.equal((await GET(req("example.invalid"))).status, 403);
  process.env.HACKRF_WEBUI_TOKEN = "fixture";
  assert.equal((await GET(req())).status, 401);
  assert.equal(hardware.mock.callCount(), 0);
  delete process.env.HACKRF_WEBUI_TOKEN;
  const read = async () => {
    const response = await GET(req());
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    const text = await response.text();
    assert.doesNotMatch(text, /SIMULATED/); // exact simulator serial, not the lowercase firmware name
    assert.doesNotMatch(text, /sensitive|secret|serial|radioText|\/home\/|latitude|longitude|\.sqlite/i);
    return JSON.parse(text) as SystemStatus;
  };
  const put = sqliteDb.prepare("INSERT INTO scan_runs(id,module,mode,status,started_at_ms,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,1,1)");
  const at = Date.now() - 15000;
  for (const [i, state] of ["high-speed:480", "disconnected:", "degraded:12", "high-speed:480"].entries()) {
    put.run(String(i), "simulator", "receiver-activity-v1:usb-link", state, at + i);
  }
  put.run("noise", "sensitive", "receiver-activity-v1:issue", "error", at);
  put.run("other", "fm", "receiver-activity-v1:issue", "stream-loss", at + 5);
  put.run("not-this-source", "usb", "receiver-activity-v1:usb-link", "degraded:12", at + 6);
  put.run("old", "fm", "receiver-activity-v1:issue", "error", 5);
  const before = sqliteDb.prepare("SELECT total_changes() AS n").get();
  const initial = await read();
  assert.deepEqual(sqliteDb.prepare("SELECT total_changes() AS n").get(), before);
  assert.equal(initial.historyAvailable, true);
  assert.deepEqual(initial.events.filter(e => e.module === "usb").map(e => e.atMs), [at+3,at+2,at+1,at]);
  assert.equal(initial.events[0].module, "fm");
  assert.ok(initial.events[0].advice);
  assert.equal(initial.events.length, 5);
  assert.equal(initial.clients, 0);
  assert.deepEqual(initial.sessions, []);
  assert.equal(initial.simulator, true);
  assert.equal(initial.replay, true);
  assert.ok(initial.host.totalBytes && initial.host.totalBytes > 0);
  assert.equal(hardware.mock.calls.some(c => c.arguments[0] === true), false);
  const session = await radioSupervisor.createSession({ kind: "fm", module: "fm", controls, station });
  const abort = new AbortController();
  try {
    const active = await read();
    assert.equal(active.clients, 0, "internal telemetry observer is not a browser");
    assert.equal(active.sessions[0].module, "fm");
    const open = () => events(req("127.0.0.1", abort.signal), { params: Promise.resolve({ sessionId: session.id }) });
    const first = await open(), second = await open();
    assert.equal((await read()).clients, 2);
    await second.body!.cancel();
    assert.equal((await read()).clients, 1);
    abort.abort();
    assert.equal((await read()).clients, 0);
    assert.ok(first.ok);
    assert.equal(radioSupervisor.listSessions()[0].id, session.id);
    const subscriber = new AbortController();
    const client = await events(req("127.0.0.1", subscriber.signal), { params: Promise.resolve({ sessionId: session.id }) });
    const reader = client.body!.getReader();
    try {
      assert.equal((await reader.read()).done, false);
      assert.equal((await read()).clients, 1);
      await radioSupervisor.stopSession(session.id);
      const completed = await Promise.race([
        (async () => { while (!(await reader.read()).done) { /* drain final snapshots */ } return true; })(),
        new Promise(resolve => setTimeout(() => resolve(false), 350)),
      ]);
      assert.equal(completed, true, "stopping from another client must close this stream, not just hide its count");
      assert.equal((await read()).clients, 0);
    } finally { subscriber.abort(); }
  } finally {
    abort.abort();
    await radioSupervisor.stopSession(session.id);
  }
  assert.deepEqual((await read()).sessions, []);
  for (const kind of ["ais", "adsb"] as const) {
    const replay = await radioSupervisor.createSession(kind === "ais" ? { kind, module: kind } : { kind, module: kind });
    try {
      const sample = await read();
      assert.equal(sample.sessions[0].module, kind);
      assert.equal(sample.clients, 0);
      assert.equal(sample.hardware.usbLink?.testAvailability, "busy", "managed replay reserves the receiver too");
    } finally { await radioSupervisor.stopSession(replay.id); }
  }
});

test("degraded USB, low power, decoder errors and saturation have separate actionable alerts", async () => {
  const { currentAlerts, receiverActivity, publicHardware } = await statusModule();
  const base: SystemStatus = {
    sampledAt: now, version: "test", node: "test", platform: "linux", arch: "x64", release: "test", cpus: 2,
    host: { uptimeSeconds: 1000, totalBytes: 1000, availableBytes: 720, cpuPercent: 25, temperatureC: 42,
      mainsOnline: false, battery: { percent: 9, state: "discharging" } },
    simulator: false, replay: false, sessions: [receiverActivity(fm, stream, now)], clients: 1,
    hardware: publicHardware({ state: "connected", serial: "sensitive", activeStream: stream, product: "HackRF One",
      firmware: "v2.1.0", hardware: "r10", binaryPath: "/secret/path", message: "sensitive",
      binaryAvailable: true, cliAvailable: true, ffmpegAvailable: true,
      usbLink: { source: "usb", state: "degraded", speedMbps: 12, testAvailability: "unavailable",
        sampleRateHz: null, nominalBytesPerSecond: null } }),
    adsb: "error", ais: "stopped", alerts: [], events: [], historyAvailable: true,
  };
  const alerts = currentAlerts(base);
  assert.deepEqual(alerts.map(x => x.module).sort(), ["adsb", "fm", "host", "usb"]);
  assert.ok(alerts.every(x => x.advice && x.atMs === now));
  assert.equal(alerts.find(x => x.module === "host")?.severity, "error");
  assert.doesNotMatch(JSON.stringify(base), /secret|sensitive/);
  base.host.mainsOnline = true;
  base.host.battery = { percent: 9, state: "charging" };
  assert.ok(!currentAlerts(base).some(x => x.module === "host"));
});
