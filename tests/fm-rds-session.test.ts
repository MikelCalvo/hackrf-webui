import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Module from "node:module";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";

import type { FmRds } from "@/lib/fm-rds";
import { FmRdsDecoder } from "@/server/fm-rds";
import type { FmSessionSnapshot, RadioSessionEvent } from "@/lib/radio-session";
import type { stationFromTune } from "@/lib/station-library";

const origin = { id: "first", name: "Catalogue station", freqMhz: 99.9 };
const next = { id: "next", name: "Next catalogue station", freqMhz: 100.5 };
const originHz = 99_900_000;
const nextHz = 100_500_000;
const controls = { lna: 16, vga: 12, audioGain: 1 };
const group = (hz = originHz, pi = "E123") => `RDS freq=${hz} blocks=${pi},04A0,E102,4142\n`;
const ack = (mhz: number) => `RETUNED target=${mhz.toFixed(6)} MHz tuned=${(mhz + 0.1).toFixed(6)} MHz\n`;
const fail = (mhz: number) => `RETUNE_FAILED target=${mhz.toFixed(6)} MHz error=HACKRF_ERROR_OTHER\n`;

// Keep real group admission and PI confirmation. Fill out the presentation
// fields to exercise what the history writer and live view may expose.
const ingested: Array<readonly number[]> = [];
const observations: { site: import("@/lib/fm-survey").FmSite; sample: import("@/lib/fm-survey").FmObservation }[] = [];
const scans: import("@/lib/fm-survey").FmScan[] = [];
let storageDown = false;
class DecoderDouble extends FmRdsDecoder {
  override ingest(blocks: readonly number[], nowMs: number) {
    ingested.push(blocks);
    return super.ingest(blocks, nowMs);
  }
  override snapshot(freqHz: number, nowMs: number): FmRds | null {
    const decoded = super.snapshot(freqHz, nowMs);
    return decoded && {
      ...decoded, ps: "AIR PS", radioText: "Live multiplex", alternativeFrequenciesHz: [103_300_000],
    };
  }
}

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  commands: string[] = [];
  exitCode: number | null = null;
  signalCode: string | null = null;
  private closing = false;

  constructor() {
    super();
    this.stdin.on("data", (bytes: Buffer) => this.commands.push(bytes.toString()));
  }
  kill(signal: string) {
    if (!this.closing) {
      this.closing = true;
      queueMicrotask(() => { this.signalCode = signal; this.close(); });
    }
    return true;
  }
  close() {
    this.exitCode ??= 0;
    this.stdout.end();
    this.emit("close");
  }
}

const drivers = new Map<number, FakeChild>();
const recents: ReturnType<typeof stationFromTune>[] = [];
let disconnected = false;
const simulator = (enabled: boolean) => { process.env.HACKRF_WEBUI_SIMULATOR = enabled ? "1" : "0"; };

async function setup(t: TestContext, simulated = false) {
  for (const [key, value] of Object.entries({ HACKRF_WEBUI_NATIVE_BIN: process.execPath, HACKRF_WEBUI_SIMULATOR: "0" })) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  simulator(simulated);
  drivers.clear();
  observations.length = scans.length = recents.length = ingested.length = 0;
  storageDown = false;
  disconnected = false;
  const runtime = { stop: async () => {}, getStatus: () => ({ state: "idle" }) };
  const loader = Module as typeof Module & { _load: (id: string, parent: unknown, main: boolean) => unknown };
  const load = loader._load;
  t.mock.method(loader, "_load", function (this: typeof Module, id: string, parent: unknown, main: boolean) {
    if (id === "server-only") return {};
    if (id === "@/server/fm-history") return {
      recordFmObservation(site: unknown, sample: unknown) {
        if (storageDown) throw new Error("Disk unavailable");
        observations.push({ site, sample } as typeof observations[number]);
      },
      saveFmScan(scan: typeof scans[number]) {
        if (storageDown) throw new Error("Disk unavailable");
        scans.push(structuredClone(scan));
      },
    };
    if (id === "@/server/fm-rds") return { FmRdsDecoder: DecoderDouble };
    if (id === "@/server/station-library") return { recordConfirmedStation: (station: ReturnType<typeof stationFromTune>) => recents.push(station) };
    if (id === "@/server/activity-events" || id === "@/server/radio/activity-history") return { trackReceiverActivity: () => {} };
    if (id === "@/server/ais-runtime") return { aisRuntime: runtime };
    if (id === "@/server/adsb-runtime") return { adsbRuntime: runtime };
    if (id === "@/server/usb-link") return {
      getSimulatedUsbFixture: () => undefined,
      readUsbLink: () => ({ identity: null, link: { state: disconnected ? "disconnected" : "unknown", speedMbps: null, source: "usb" } }),
    };
    if (id === "@/server/usb-performance") return {
      USB_TEST_SAMPLE_RATE: 20_000_000, usbExecutablePath: () => true, usbTestReadiness: () => ({ refusal: null }),
    };
    if (id === "node:child_process") return {
      ...load.call(this, id, parent, main) as object,
      spawnSync: () => ({ status: 0 }),
      spawn: (cmd: string) => {
        const child = new FakeChild();
        if (cmd === process.execPath) drivers.set(drivers.size, child);
        return child;
      },
    };
    return load.call(this, id, parent, main);
  });
  const { hackrfService } = await import("@/server/hackrf");
  const { radioSupervisor } = await import("@/server/radio/supervisor");
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_800_000_000_000 });
  t.after(async () => { await radioSupervisor.stopAllSessions(); await hackrfService.stopStream(); });
  const { id } = await radioSupervisor.createSession({ kind: "fm", module: "fm", station: origin, controls });
  const events: RadioSessionEvent[] = [];
  radioSupervisor.subscribe(id, (event) => events.push(event));
  const current = () => {
    const snapshot = radioSupervisor.getSession(id);
    assert.equal(snapshot?.kind, "fm");
    return snapshot;
  };
  const update = (patch: Parameters<typeof radioSupervisor.updateSession>[1]) => radioSupervisor.updateSession(id, patch);
  const tick = (ms = 300) => t.mock.timers.tick(ms);
  const write = (s: string) => drivers.get(0)!.stderr.write(s);
  return { hackrfService, radioSupervisor, id, events, current, update, tick, write };
}



test("SURVEY is private: fresh groups after ACK, never visible as live RDS, fenced by restore", async (t) => {
  const { hackrfService: device, write, current } = await setup(t);
  const id = current().streamId!;
  assert.ok(device.retune(nextHz, "probe", "wfm", null, id, "survey"));
  assert.deepEqual(drivers.get(0)!.commands, [`SURVEY ${nextHz}\n`]);
  write(group(nextHz) + ack(next.freqMhz) + group(nextHz));
  assert.equal(device.getWfmSurveyRds(id, nextHz), null);
  write(group(nextHz));
  assert.equal(device.getWfmSurveyRds(id, nextHz)?.pi, "E123");
  assert.equal(device.getWfmRds(id, nextHz), null);
  assert.equal(device.getWfmSurveyRds(id, originHz), null);
  assert.equal(device.getWfmSurveyRds("other", nextHz), null);
  assert.ok(device.retune(originHz, origin.name, "wfm", null, id, "seek"));
  assert.equal(device.getWfmSurveyRds(id, nextHz), null);
  write(ack(origin.freqMhz) + group().repeat(2));
  assert.equal(device.getWfmSurveyRds(id, originHz), null);
  assert.ok(device.resumeWfmAudio(id, originHz));
  assert.equal(device.getWfmRds(id, originHz), null);
});

function spectrum(hz: number, signal = true, offset = 0) {
  const bins = Array.from({ length: 128 }, (_, i) => signal && Math.abs(i - 64) < 4 ? 1 : .45);
  return `SPECTRUM center=${hz} span=2000000 peak=64 bins=${bins.join(",")} wfmOffsetHz=${offset}\n`;
}

for (const [mhz, offset, expected] of [
  [80, 0, true], [99.85, 50_000, false], [99.85, -50_000, false], [99.85, 0, true], [99.875, 0, true],
] as const) test(`passive ${mhz} MHz: check the actual tuned center, offset ${offset}`, async (t) => {
  const { update, tick, current, write } = await setup(t);
  const hz = Math.round(mhz * 1e6);
  await update({ station: { id: `dial:${hz}`, name: `FM ${mhz}`, freqMhz: mhz } });
  write(ack(mhz)); tick();
  assert.equal(current().activeStation?.freqMhz, mhz);
  const bins = Array.from({ length: 128 }, (_, i) => Math.abs((i - 64) * 15625 - offset) <= 46000 ? 1 : .40);
  for (let n = 0; n < 6; n++) {
    write(`SPECTRUM center=${hz} span=2000000 peak=${bins.indexOf(1)} bins=${bins.join(",")}\n`);
    tick();
  }
  assert.deepEqual(observations.map(({ sample }) => sample.freqHz), expected ? [hz] : []);
});

test("real WFM groups on a detuned dial remain live but cannot create a discovery", async (t) => {
  const flags = spawnSync("pkg-config", ["--cflags", "--libs", "libhackrf"], { encoding: "utf8" });
  if (flags.status !== 0 || spawnSync("cc", ["--version"]).status !== 0) return t.skip("Native compiler required");
  const dir = mkdtempSync(path.join(tmpdir(), "fm-center-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, "receiver");
  execFileSync("cc", ["-std=c11", "-O2", "tests/native-rds.c", "-o", exe, ...flags.stdout.trim().split(/\s+/), "-lm"]);
  const { current, update, write, tick } = await setup(t);
  const hz = 100_040_000;
  await update({ station: { id: `dial:${hz}`, name: "FM 100.04", freqMhz: 100.04 } });
  write(ack(100.04)); tick();
  for (const offset of [-40000, 40000, 0]) {
    const run = spawnSync(exe, ["offset", String(offset)], { encoding: "utf8", timeout: 10000 });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "");
    let frames = 0;
    for (const line of run.stderr.trim().split("\n")) {
      write(line + "\n");
      if (line.startsWith("SPECTRUM ")) { frames++; tick(200); }
    }
    assert.equal(frames, 12);
    assert.equal(current().rds?.pi, "E123");
    assert.equal(current().audioAvailable, true);
    assert.deepEqual(observations.map(({ sample }) => [sample.freqHz, sample.pi]),
      offset ? [] : [[hz, "E123"]], `discriminator offset ${offset} Hz`);
  }
});

test("off-center or missing spectrum cannot promote a live PI to a reception", async (t) => {
  const { current, tick, write } = await setup(t);
  write(group().repeat(2)); tick();
  assert.equal(current().rds?.pi, "E123");
  assert.equal(observations.length, 0);
  const adjacent = Array.from({ length: 128 }, (_, i) => Math.abs(i - 61) <= 2 ? 1 : .40);
  for (let n = 0; n < 6; n++) {
    write(`SPECTRUM center=${originHz} span=2000000 peak=61 bins=${adjacent.join(",")}\n` + group().repeat(2));
    tick();
  }
  assert.equal(current().rds?.pi, "E123");
  assert.equal(observations.length, 0);
  // The decoder can retain a PI longer than the spectrum window. Never
  // transfer that PI to a later, centered signal without new groups.
  tick(1800);
  for (let n = 0; n < 3; n++) { write(spectrum(originHz)); tick(); }
  assert.equal(current().rds?.pi, "E123");
  assert.deepEqual(observations.map(({ sample }) => sample.pi), [null]);
  write(group(originHz, "CAFE").repeat(2)); tick();
  assert.equal(current().rds?.pi, "CAFE");
  assert.deepEqual(observations.map(({ sample }) => sample.pi), [null], "wait for a report covering this PI");
  write(spectrum(originHz, true, 40_000)); tick();
  assert.deepEqual(observations.map(({ sample }) => sample.pi), [null]);
  write(spectrum(originHz)); tick(120);
  write(group(originHz, "BEEF").repeat(2)); tick(180);
  tick(100);
  write(group(originHz, "BEEF") + spectrum(originHz)); tick(60);
  write(group(originHz, "BEEF")); tick(140);
  assert.deepEqual(observations.map(({ sample }) => sample.pi), [null, "BEEF"]);
});

const rejectedGroup = (hz: number) => `RDS freq=${hz} blocks=E123,0CA0,FFFF,4142\n`; // C' must repeat PI

for (const gap of [0, 200]) test(`rejected RDS cannot reattribute a skipped native report (${gap} ms)`, async (t) => {
  const { current, tick, write } = await setup(t);
  tick(400);
  write(spectrum(originHz)); tick(200); // sampled at 600 ms
  write(group().repeat(2) + spectrum(originHz, true, -40_000));
  tick(gap); // the 300 ms poll never sees this off-center report
  write(rejectedGroup(originHz) + spectrum(originHz)); tick(300 - gap);
  assert.equal(current().rds?.pi, "E123", "live decoding is independent of evidence");
  assert.deepEqual(observations.map(({ sample }) => sample.pi), [null]);
  // An invalid group must neither arm the report nor erase a valid one.
  write(group(originHz, "BEEF").repeat(2) + rejectedGroup(originHz) + spectrum(originHz)); tick();
  assert.deepEqual(observations.map(({ sample }) => sample.pi), [null, "BEEF"]);
});

test("rejected RDS cannot carry a probe identity to the next survey report", async (t) => {
  const { current, hackrfService: device, write } = await setup(t);
  const id = current().streamId!;
  assert.ok(device.retune(nextHz, "probe", "wfm", null, id, "survey"));
  write(ack(next.freqMhz) + group(nextHz).repeat(2) + spectrum(nextHz, true, 40_000));
  write(rejectedGroup(nextHz) + spectrum(nextHz));
  assert.equal(device.getWfmSurveyRds(id, nextHz)?.pi, "E123");
  assert.equal(device.getReportedWfmRds(id, device.getSpectrumFeed().frame, true), null);
  write(group(nextHz, "CAFE").repeat(2) + spectrum(nextHz));
  assert.equal(device.getReportedWfmRds(id, device.getSpectrumFeed().frame, true)?.pi, "CAFE");
  assert.equal(current().rds, null);
});

test("RDS after a spectrum line cannot borrow that report, even in the same millisecond", async (t) => {
  const { current, tick, write } = await setup(t);
  tick();
  write(spectrum(originHz)); tick();
  write(spectrum(originHz) + group().repeat(2)); tick();
  assert.equal(current().rds?.pi, "E123");
  assert.deepEqual(observations.map(({ sample }) => sample.pi), [null]);
  write(group() + spectrum(originHz, true, 40000)); tick();
  assert.deepEqual(observations.map(({ sample }) => sample.pi), [null]);
});

test("a new PI cannot inherit the prior carrier or rely on a legacy frame with no offset", async (t) => {
  const { current, tick, write } = await setup(t);
  tick();
  for (let n = 0; n < 3; n++) { write(spectrum(originHz)); tick(); }
  assert.deepEqual(observations.map(({ sample }) => sample.pi), [null]);
  write(spectrum(originHz, true, -40_000) + group().repeat(2)); tick();
  assert.equal(current().rds?.pi, "E123");
  for (let n = 0; n < 4; n++) {
    write(spectrum(originHz).replace(" wfmOffsetHz=0", "") + group().repeat(2)); tick();
  }
  assert.deepEqual(observations.map(({ sample }) => sample.pi), [null]);
  for (let n = 0; n < 2; n++) { write(group() + spectrum(originHz)); tick(); }
  assert.deepEqual(observations.map(({ sample }) => sample.pi), [null, "E123"]);
});

test("passive history requires reception and excludes stale RDS, free text and all seek probes", async (t) => {
  const { write, tick, current, update } = await setup(t);
  const site = { key: "local", label: "Local" };
  assert.deepEqual(current().site, site);
  for (let i = 0; i < 7; i++) { write(spectrum(originHz, false)); tick(); }
  assert.equal(observations.length, 0);
  write(group() + spectrum(originHz)); tick();
  write(group() + spectrum(originHz)); tick();
  assert.ok((observations[0]?.sample.snrDb ?? 0) > 10);
  assert.deepEqual(observations, [{ site, sample: { freqHz: originHz, pi: "E123", ps: "AIR PS",
    at: Date.now() - 300, snrDb: observations[0].sample.snrDb, alternativeFrequenciesHz: [103300000] } }]);
  tick(9000);
  assert.equal(observations.length, 1);
  await update({ seek: 1 });
  for (let i = 0; i < 2; i++) { write(spectrum(originHz) + group().repeat(2)); tick(); }
  assert.equal(observations.length, 1);
  await update({ seek: 0 });
  assert.ok(current().audioAvailable);
  assert.equal(drivers.get(0)!.commands.length, 0);
  const other = { key: "city:test", label: "Other" };
  await update({ station: next, site: other });
  write(fail(next.freqMhz)); tick();
  assert.deepEqual(current().site, site);
  await update({ station: next, site: other });
  write(ack(next.freqMhz)); tick();
  assert.deepEqual(current().site, other);
  for (let i = 0; i < 10; i++) { write(spectrum(nextHz)); tick(); }
  assert.equal(observations.length, 2);
  assert.equal(observations[1].sample.pi, null);
  assert.ok(observations[1].sample.snrDb! > 10);
  assert.deepEqual(observations[1].site, other);
  storageDown = true;
  write(group(nextHz, "FACE").repeat(2) + spectrum(nextHz)); tick();
  assert.ok(current().audioAvailable);
  assert.match(current().scanMessage!, /history/i);
});

test("moving receiver area on the same station needs fresh RDS confirmation", async (t) => {
  const { update, tick, current, write } = await setup(t);
  tick();
  write(group() + spectrum(originHz)); tick();
  write(group() + spectrum(originHz)); tick();
  assert.equal(current().rds?.pi, "E123");
  assert.equal(observations[0].sample.pi, "E123");
  const site = { key: "city:test", label: "Other" };
  await update({ station: origin, site });
  assert.deepEqual(current().site, site);
  assert.equal(current().rds, null);
  tick();
  write(group() + spectrum(originHz)); tick();
  assert.equal(current().rds, null);
  assert.equal(observations.length, 1);
  write(group() + spectrum(originHz)); tick();
  assert.deepEqual(observations[1].site, site);
  assert.equal(observations[1].sample.pi, "E123");
});

test("two-phase survey keeps the origin, rechecks candidates, and resumes only after a restore ACK", async (t) => {
  const { current, update, tick, write, events } = await setup(t);
  const { commands } = drivers.get(0)!;
  const streamId = current().streamId;
  await update({ scan: "start" });
  assert.equal(current().scan?.stage, "sweep");
  assert.equal(current().audioAvailable, false);
  for (const patch of [{ scan: "start" } as const, { station: next }, { controls }, { seek: 1 } as const]) {
    await assert.rejects(update(patch), /scan/i);
  }
  let done = 0;
  for (let i = 0; i < 320 && current().scan; i++) {
    const scan = current().scan!;
    assert.deepEqual(current().activeStation, origin);
    assert.equal(current().pendingStation, null);
    assert.equal(current().rds, null);
    assert.equal(current().seeking, null);
    assert.equal(current().audioAvailable, false);
    if (commands.length > done) {
      const cmd = commands[done++];
      assert.equal(cmd, `${scan.stage === "verify" ? "SURVEY" : "SEEK"} ${scan.freqHz}\n`);
      write(ack(scan.freqHz / 1e6));
    }
    const hz = scan.freqHz;
    // 89 disappears, 90 has decodable RDS but the carrier is 40 kHz off.
    const signal = hz === 88e6 || hz === 90e6 || (hz === 89e6 && scan.stage === "sweep");
    if ((hz === 89e6 || hz === 90e6) && scan.stage === "verify") write(group(hz, "DEAD").repeat(2));
    if (hz === 88e6) write(group(hz, "CDEF").repeat(2));
    write(spectrum(hz, signal, hz === 90e6 ? 40000 : 0));
    tick();
  }
  assert.equal(current().scan, null);
  assert.deepEqual(commands.slice(-5), ["SURVEY 88000000\n", "SURVEY 89000000\n", "SURVEY 90000000\n", "SEEK 99900000\n", "LISTEN 99900000\n"]);
  assert.equal(drivers.size, 1);
  assert.equal(scans.length, 1);
  assert.equal(scans[0].status, "complete");
  assert.deepEqual(scans[0].results.map((r) => [r.freqHz, r.pi, r.ps]), [[88e6, "CDEF", "AIR PS"]]);
  assert.doesNotMatch(JSON.stringify([events, scans]), /Live multiplex/);
  assert.deepEqual(observations, []);
  assert.deepEqual(recents, []);
  assert.equal(current().streamId, streamId);
  assert.ok(current().audioAvailable);
  assert.equal(current().rds, null);
});

test("scan cancellation drains the pending command, never listening after failed restore", async (t) => {
  const { current, tick, update, write } = await setup(t);
  await update({ scan: "start" });
  const { commands } = drivers.get(0)!;
  assert.deepEqual(commands, ["SEEK 88000000\n"]);
  await update({ scan: "cancel" });
  assert.ok(current().scan?.cancelling);
  tick(600);
  assert.equal(commands.length, 1);
  write(ack(88)); tick();
  assert.equal(current().scan?.stage, "restore");
  write(fail(origin.freqMhz)); tick();
  assert.equal(current().state, "error");
  assert.equal(current().scan, null);
  assert.equal(scans[0].status, "failed");
  assert.equal(current().audioAvailable, false);
  tick(2400);
  assert.deepEqual(commands, ["SEEK 88000000\n", "SEEK 99900000\n"]);
  assert.equal(current().audioAvailable, false);
});

for (const reason of ["loss", "timeout", "stop", "storage"]) test(`scan safety: ${reason}`, async (t) => {
  const { current, tick, update, write, radioSupervisor, id } = await setup(t);
  await update({ scan: "start" });
  assert.ok(current().scan);
  if (reason === "stop") {
    await radioSupervisor.stopSession(id);
    assert.equal(scans[0].status, "cancelled");
  } else if (reason === "storage") {
    storageDown = true;
    await update({ scan: "cancel" });
    write(ack(88)); tick(); write(ack(origin.freqMhz)); tick();
    assert.ok(current().audioAvailable);
    assert.match(current().scanMessage!, /not saved/i);
  } else {
    disconnected = reason === "loss";
    tick(reason === "timeout" ? 5400 : 300);
    assert.equal(current().state, "error");
    write(ack(88)); tick();
    assert.equal(current().audioAvailable, false);
    assert.equal(scans[0].status, "failed");
  }
  assert.equal(scans.length, reason === "storage" ? 0 : 1);
});

const rdsOf = (snapshot: RadioSessionEvent["snapshot"]) => (snapshot as FmSessionSnapshot).rds ?? null;
const pollRds = (events: RadioSessionEvent[]) => rdsOf(events.at(-1)!.snapshot);

test("strict native RDS lines reach only the live FM projection, not catalogue or recents", async (t) => {
  const { write, tick, current, events, radioSupervisor } = await setup(t);
  const valid = group();
  write([
    ` ${valid}`, valid.replace("RDS ", "RDS  "), valid.replace("E123", "e123"), valid.replace("E123", "0xE123"),
    valid.replace("E123", "E12"), valid.replace(",4142", ""), valid.replace("4142", "4142,ABCD"),
    valid.replace("99900000", "099900000"), valid.replace("99900000", "99900000.0"),
    valid.replace("99900000", "9.99e7"), valid.replace("99900000", "+99900000"),
    valid.trimEnd() + " \n", valid.trimEnd() + "\u2028\n", group(nextHz),
  ].join(""));
  tick();
  assert.deepEqual(ingested, []);
  assert.equal(pollRds(events), null);
  write(valid.slice(0, 18));
  write(valid.slice(18).replace("\n", "\r\n"));
  assert.deepEqual(ingested, [[0xe123, 0x04a0, 0xe102, 0x4142]]);
  assert.equal(rdsOf(current()), null);
  write(valid);
  tick();
  const rds = pollRds(events);
  assert.equal(rds?.pi, "E123");
  assert.equal(rds?.freqHz, originHz);
  assert.equal(rds?.radioText, "Live multiplex");
  assert.deepEqual(rdsOf(current()), rds);
  assert.deepEqual(rdsOf(radioSupervisor.listSessions()[0]), rds);
  assert.deepEqual(current().activeStation, origin);
  assert.deepEqual(recents, [], "RDS is not the sample confirmation used for recents");
  write("LEVEL rms=0.1 peak=0.2 rf=0.3\n");
  tick();
  assert.equal(recents.length, 1);
  assert.match(JSON.stringify(recents), /Catalogue station/);
  assert.doesNotMatch(JSON.stringify(recents), /Live multiplex|AIR PS|E123/);
  assert.doesNotMatch(JSON.stringify(radioSupervisor.getDebugSnapshot().recentSessionEvents), /Live multiplex|AIR PS|E123/);
});

test("a malformed RDS line cannot impersonate ordinary signal telemetry", async (t) => {
  const { write, tick, current } = await setup(t);
  write(group().trimEnd() + " LEVEL rms=0.1 peak=0.2 rf=0.3\n");
  tick();
  assert.equal(current().telemetry, null);
  assert.deepEqual(recents, []);
  write("LEVEL rms=0.1 peak=0.2 rf=0.3\n");
  tick();
  assert.ok(current().telemetry);
  assert.equal(recents.length, 1);
});

test("RDS clears immediately on retune and reacquires after an A to B to A round trip within one interval", async (t) => {
  const { write, tick, current, events, update } = await setup(t);
  write(group().repeat(2));
  tick();
  assert.equal(pollRds(events)?.pi, "E123");
  const streamId = current().streamId;
  await update({ station: next });
  assert.equal(current().state, "tuning");
  assert.equal(rdsOf(current()), null);
  write(group().repeat(2) + group(nextHz, "A001").repeat(2));
  assert.equal(ingested.length, 2);
  write(ack(next.freqMhz) + group(nextHz, "A001").repeat(2));
  assert.equal(rdsOf(current()), null, "session has not confirmed the new station yet");
  assert.equal(ingested.length, 4);
  await update({ station: origin }); // Reconciles the ACK and retunes before the next tick.
  assert.equal(rdsOf(current()), null);
  write(ack(origin.freqMhz) + group(nextHz, "A001") + group(originHz, "E123"));
  tick();
  assert.equal(current().streamId, streamId);
  assert.deepEqual(current().activeStation, origin);
  assert.equal(pollRds(events), null, "one fresh group cannot reuse the original PI confirmation");
  write(group(originHz, "E123"));
  tick();
  assert.equal(pollRds(events)?.pi, "E123");
});

test("a failed retune restores playback but requires fresh RDS groups at the old frequency", async (t) => {
  const { write, tick, current, events, update } = await setup(t);
  write(group().repeat(2));
  tick();
  assert.equal(pollRds(events)?.pi, "E123");
  await update({ station: next });
  write(fail(101.3) + group());
  tick();
  assert.equal(current().state, "tuning");
  write(fail(next.freqMhz) + group(nextHz).repeat(2) + group());
  tick();
  assert.equal(current().state, "active");
  assert.deepEqual(current().activeStation, origin);
  assert.equal(events.at(-1)?.type, "session-error");
  assert.equal(pollRds(events), null);
  write(group());
  tick();
  assert.equal(pollRds(events)?.pi, "E123");
});

test("seek suppresses RDS on probes and restored frequency until listening resumes", async (t) => {
  const { write, tick, current, update } = await setup(t);
  write(group().repeat(2));
  tick();
  assert.equal(rdsOf(current())?.pi, "E123");
  await update({ seek: 1 });
  write(group().repeat(2));
  assert.equal(ingested.length, 2);
  assert.equal(rdsOf(current()), null);
  tick(1500);
  assert.equal(current().pendingStation?.freqMhz, 101.1);
  write(ack(101.1) + group(101_100_000, "DCBA").repeat(2));
  tick();
  assert.equal(current().seeking, 1);
  assert.equal(rdsOf(current()), null);
  await update({ seek: 0 });
  write(ack(origin.freqMhz) + group().repeat(2));
  tick();
  assert.equal(current().seeking, null);
  assert.ok(drivers.get(0)!.commands.includes(`LISTEN ${originHz}\n`));
  assert.equal(rdsOf(current()), null);
  assert.equal(ingested.length, 2);
  write(group().repeat(2));
  assert.equal(rdsOf(current())?.pi, "E123");
  assert.deepEqual(recents, []);
});

test("a native SEEK command keeps RDS suspended after its ACK until LISTEN", async (t) => {
  const { hackrfService, write, current } = await setup(t);
  write(group().repeat(2));
  assert.equal(rdsOf(current())?.pi, "E123");
  const streamId = current().streamId!;
  assert.ok(hackrfService.retune(nextHz, next.name, "wfm", null, streamId, "seek"));
  write(ack(next.freqMhz) + group(nextHz).repeat(2));
  assert.deepEqual(drivers.get(0)!.commands, [`SEEK ${nextHz}\n`]);
  assert.equal(ingested.length, 2);
  assert.equal(hackrfService.getWfmRds(streamId, nextHz), null);
  assert.ok(hackrfService.resumeWfmAudio(streamId, nextHz));
  write(group(nextHz).repeat(2));
  assert.equal(hackrfService.getWfmRds(streamId, nextHz)?.pi, "E123");
  assert.equal(rdsOf(current()), null, "the FM session still owns a different frequency");
});

test("cancelling seek before a native command cannot stitch RDS across listening phases", async (t) => {
  const { write, tick, current, update } = await setup(t);
  write(group().repeat(2));
  tick();
  assert.equal(rdsOf(current())?.pi, "E123");
  write(group().slice(0, 20));
  await update({ seek: 1 });
  await update({ seek: 0 });
  assert.deepEqual(drivers.get(0)!.commands, []);
  write(group().slice(20) + group());
  assert.equal(rdsOf(current()), null);
  write(group());
  assert.equal(rdsOf(current())?.pi, "E123");
});

test("RDS read expires after six seconds even between snapshot events", async (t) => {
  const { write, tick, current, events, radioSupervisor } = await setup(t);
  write(group().repeat(2));
  tick(6_000);
  assert.equal(rdsOf(current())?.pi, "E123");
  tick(1);
  assert.equal(rdsOf(current()), null);
  assert.equal(rdsOf(radioSupervisor.listSessions()[0]), null);
  tick(299);
  assert.equal(pollRds(events), null);
});

test("a passive System Status read cannot be the observer that resets a native decoder", async (t) => {
  const { write, tick, current, radioSupervisor } = await setup(t);
  write(group().repeat(2));
  tick();
  assert.equal(rdsOf(current())?.pi, "E123");
  disconnected = true;
  assert.equal(radioSupervisor.readHardware().usbLink?.state, "disconnected");
  assert.equal(rdsOf(current())?.pi, "E123", "reading the dashboard must not reset RDS");
  tick();
  assert.equal(rdsOf(current()), null, "the owning receiver still applies USB loss");
});

test("USB loss clears RDS without waiting for the child to close", async (t) => {
  const { write, tick, current } = await setup(t);
  write(group().repeat(2));
  tick();
  assert.equal(rdsOf(current())?.pi, "E123");
  disconnected = true;
  tick();
  write(group().repeat(2));
  assert.equal(rdsOf(current()), null);
  disconnected = false;
  tick();
  assert.equal(rdsOf(current()), null);
  write(group().repeat(2));
  assert.equal(rdsOf(current())?.pi, "E123");
});

test("RDS cannot survive a stopped stream or arrive from its retired stderr on a same-Hz replacement", async (t) => {
  const { hackrfService, radioSupervisor, id, write, current, update } = await setup(t);
  write(group().repeat(2));
  assert.equal(rdsOf(current())?.pi, "E123");
  const oldStreamId = current().streamId;
  await update({ controls: { ...controls, audioGain: 2 } });
  assert.notEqual(current().streamId, oldStreamId);
  write(group().repeat(2));
  assert.equal(rdsOf(current()), null);
  drivers.get(1)!.stderr.write(group().repeat(2));
  assert.equal(rdsOf(current())?.pi, "E123");
  const stop = hackrfService.stopStream();
  drivers.get(1)!.stderr.write(group().repeat(2));
  assert.equal(rdsOf(current()), null);
  await stop;
  assert.equal(rdsOf(current()), null);
  await radioSupervisor.stopSession(id);
  assert.equal(radioSupervisor.getSession(id), null);
});

test("simulator survey follows every virtual station, returns and remains cancellable mid-verification", async (t) => {
  const { current, update, tick, events } = await setup(t, true);
  const original = current().streamId;
  for (const cancel of [false, true]) {
    await update({ scan: "start" });
    const id = current().scan?.id;
    assert.ok(id);
    let cancelled = false;
    for (let i = 0; i < 1800 && current().scan; i++) {
      tick(100);
      if (cancel && !cancelled && current().scan?.found === 3) {
        await update({ scan: "cancel" });
        cancelled = true;
      }
    }
    assert.equal(current().scan, null);
    assert.deepEqual(current().activeStation, origin);
    assert.equal(current().streamId, original);
    assert.ok(current().audioAvailable);
    const entry = scans.find((scan) => scan.id === id)!;
    assert.equal(entry.status, cancel ? "cancelled" : "complete");
    assert.deepEqual(entry.results.map((r) => r.freqHz), Array.from({ length: cancel ? 3 : 34 }, (_,i) => 87900000 + 600000*i));
    assert.ok(entry.results.every((r) => r.snrDb && !r.pi && !r.ps));
  }
  assert.equal(recents.length, 1);
  assert.equal(observations.length, 0);
  assert.ok(events.every(({ snapshot: s }) => s.kind === "fm" && (!s.scan || (!s.rds && !s.audioAvailable && !s.spectrum))));
});

test("non-WFM streams and the simulator never feed the RDS decoder", async (t) => {
  const { hackrfService, radioSupervisor, id, current, tick } = await setup(t, true);
  const streamId = current().streamId!;
  const stderr = new PassThrough();
  hackrfService["attachTelemetry"](stderr, streamId);
  stderr.write(group().repeat(2));
  tick();
  assert.equal(rdsOf(current()), null);
  await radioSupervisor.stopSession(id);
  simulator(false);
  await hackrfService.startNfmStream({ ...controls, freqHz: originHz, label: "Non-FM" }, new AbortController().signal);
  drivers.get(0)!.stderr.write(group().repeat(2));
  assert.deepEqual(ingested, []);
  assert.ok(!Object.hasOwn(hackrfService.getStatus().activeStream!, "rds"));
});
