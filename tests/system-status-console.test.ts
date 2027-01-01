import assert from "node:assert/strict";
import { resolve } from "node:path";
import { before, test } from "node:test";
import type { ReceiverActivity, SystemStatus } from "../src/lib/system-status";

process.env.HACKRF_WEBUI_DB_PATH = resolve("../qa/status/console/unused-unit.sqlite");
process.env.HACKRF_WEBUI_CAPTURE_ROOT = resolve("../qa/status/console/unused-captures");

let model: typeof import("../src/lib/system-status-console");
before(async () => { model = await import("../src/lib/system-status-console"); });

const session: ReceiverActivity = {
  module: "fm", state: "active", startedAt: "2027-01-01T10:00:00.000Z", freqHz: 99_100_000,
  lna: 0, vga: 12, audioGain: 1, snrDb: 20.5, levelDbfs: -24, clipRate: 0,
  rds: "decoded", scanning: false, recording: false,
};
const base: SystemStatus = {
  sampledAt: Date.parse("2027-01-01T10:02:00.000Z"), version: "1.4.0", node: "v24.22.2", platform: "linux", arch: "x64", release: "6.12.8-arch1-1", cpus: 8,
  simulator: false, replay: true,
  host: { cpuPercent: 0, totalBytes: 1024, availableBytes: 768, temperatureC: null, uptimeSeconds: 100, mainsOnline: true, battery: { percent: 45, state: "charging" } },
  hardware: { state: "connected", product: "Fixture receiver", hardware: "test revision", firmware: "test firmware", usbLink: {
    state: "high-speed", source: "usb", speedMbps: 480, sampleRateHz: 8_000_000, nominalBytesPerSecond: 16_000_000, testAvailability: "busy",
  } },
  sessions: [session], clients: 1, ais: "stopped", adsb: "running", historyAvailable: true,
  alerts: [{ module: "host", severity: "warning", title: "Synthetic alert", advice: "Synthetic advice", atMs: 1_798_797_600_000 }], events: [],
};

test("export uses an exact positive list, excludes frequencies and texts, and preserves zero", () => {
  const extra = { path: "/synthetic/private", id: "synthetic-id", gps: [1, 2], token: "synthetic-secret" };
  const report = model.buildSafeStatusReport({ ...base, ...extra, host: { ...base.host, ...extra }, sessions: [{ ...session, ...extra }] });
  assert.deepEqual(report, {
    schemaVersion: 1, sampledAt: base.sampledAt, version: "1.4.0", node: "v24.22.2", platform: "linux", arch: "x64", release: "6.12.8-arch1-1", cpus: 8,
    simulator: false, replay: true,
    host: { cpuPercent: 0, totalBytes: 1024, availableBytes: 768, temperatureC: null, uptimeSeconds: 100, mainsOnline: true, battery: { percent: 45, state: "charging" } },
    hardware: { state: "connected", usbLink: { state: "high-speed", source: "usb", speedMbps: 480, testAvailability: "busy" } },
    sessions: [{ module: "fm", state: "active", durationSeconds: (base.sampledAt - Date.parse(session.startedAt)) / 1000,
      lna: 0, vga: 12, audioGain: 1, snrDb: 20.5, levelDbfs: -24, clipRate: 0, rds: "decoded", scanning: false, recording: false }],
    clients: 1, ais: "stopped", adsb: "running", historyAvailable: true,
    alerts: [{ module: "host", severity: "warning" }],
  });
});

test("invalid wire values never escape as free strings or structured values", () => {
  const malicious = "synthetic-free-data";
  const bad = {
    ...base, node: `v24.22.2-${malicious}`, version: "1.2.3\n", release: `6.12.8-${malicious}`, platform: malicious, arch: malicious,
    clients: malicious, simulator: { value: malicious }, ais: malicious, hardware: { ...base.hardware, state: malicious, usbLink: null },
    host: { ...base.host, cpuPercent: malicious, mainsOnline: malicious, battery: { state: malicious, percent: Infinity } },
    sessions: [{ ...session, rds: malicious, audioGain: malicious, scanning: malicious }, { ...session, module: malicious }],
    alerts: [{ module: "usb", severity: malicious, title: malicious }],
  } as unknown as SystemStatus;
  const report = model.buildSafeStatusReport(bad);
  assert.equal(JSON.stringify(report).includes(malicious), false);
  assert.deepEqual([report.node, report.version, report.release, report.platform, report.arch], [null, null, null, null, null]);
  assert.equal(report.host.cpuPercent, null);
  assert.equal(report.host.battery?.percent, null);
  assert.equal(report.host.mainsOnline, null);
  assert.equal(report.sessions.length, 1);
  assert.equal(report.sessions[0].rds, null);
  assert.equal(report.alerts.length, 0);
});

test("transient and terminal receiver states do not expose prior live signal or RDS", () => {
  for (const state of ["starting", "tuning", "settling", "stopping", "stopped", "error"] as const) {
    const next = { ...session, state };
    assert.deepEqual(model.currentSignal(next), { snrDb: null, levelDbfs: null, clipRate: null, rds: null });
    const safeSession = model.buildSafeStatusReport({ ...base, sessions: [{ ...next, recording: true }] }).sessions[0];
    assert.deepEqual([safeSession.lna, safeSession.vga, safeSession.audioGain, safeSession.snrDb, safeSession.recording], [null, null, null, null, null]);
  }
  assert.deepEqual(model.currentSignal(session), { snrDb: 20.5, levelDbfs: -24, clipRate: 0, rds: "decoded" });
});

test("series keep zero, break at missing or delayed samples, and bound retained points", () => {
  const points = [0, 4_000, 8_000, 12_000, 28_000, 32_000].map((at, index) => ({ at, value: [0, 10, null, 20, 35, 40][index] }));
  assert.deepEqual(model.splitSeries(points).map((part) => part.map(({ value }) => value)), [[0, 10], [20], [35, 40]]);
  let history: ReturnType<typeof model.appendHostSample> = [];
  for (let i = 0; i < 80; i++) history = model.appendHostSample(history, i * 4_000, { ...base.host, cpuPercent: i });
  assert.equal(history.length, 60);
  assert.equal(history[0]?.cpu, 20);
  assert.equal(model.appendHostSample(history, 100, base.host), history);
  assert.deepEqual(model.appendHostSample(history, 80 * 4_000, null).at(-1), { at: 320_000, cpu: null, ram: null, temperature: null });
});

test("memory distinguishes a genuine zero from absent or inconsistent host counters", () => {
  assert.deepEqual(model.memoryUsage({ ...base.host, availableBytes: 1024 }), { usedBytes: 0, percent: 0 });
  for (const pair of [{ totalBytes: null }, { availableBytes: null }, { availableBytes: 1025 }, { totalBytes: 0 }]) {
    assert.equal(model.memoryUsage({ ...base.host, ...pair }), null);
  }
});
