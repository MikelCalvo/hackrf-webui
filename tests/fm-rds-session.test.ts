import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import Module from "node:module";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";

import type { FmRds } from "@/lib/fm-rds";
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

// The protocol owner tests decoding. This double exposes the integration's
// exact admitted blocks and requires new groups after a reset or silence.
const ingested: Array<readonly number[]> = [];
class DecoderDouble {
  private pi = 0;
  private count = 0;
  private last = 0;

  reset() { this.pi = this.count = this.last = 0; }
  ingest(blocks: readonly number[], nowMs: number) {
    ingested.push(blocks);
    if (this.pi !== blocks[0] || nowMs - this.last > 6_000) this.count = 0;
    this.pi = blocks[0];
    this.count++;
    this.last = nowMs;
  }
  snapshot(freqHz: number, nowMs: number): FmRds | null {
    return this.count < 2 || nowMs - this.last > 6_000 ? null : {
      freqHz, pi: this.pi.toString(16).toUpperCase(), updatedAt: new Date(this.last).toISOString(),
      ps: "AIR PS", radioText: "Live multiplex", pty: 4, ptyLabel: "Sport",
      alternativeFrequenciesHz: [103_300_000], artist: null, title: null,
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
  recents.length = ingested.length = 0;
  disconnected = false;
  const runtime = { stop: async () => {}, getStatus: () => ({ state: "idle" }) };
  const loader = Module as typeof Module & { _load: (id: string, parent: unknown, main: boolean) => unknown };
  const load = loader._load;
  t.mock.method(loader, "_load", function (this: typeof Module, id: string, parent: unknown, main: boolean) {
    if (id === "server-only") return {};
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
