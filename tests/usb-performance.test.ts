import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import Module from "node:module";
import path from "node:path";
import { after, test } from "node:test";

const moduleLoader = Module as typeof Module & { _load: (id: string, parent: unknown, isMain: boolean) => unknown };
const load = moduleLoader._load;
moduleLoader._load = (id, parent, isMain) => id === "server-only" ? {} : load.call(moduleLoader, id, parent, isMain);
const scratch = process.env.TMPDIR ?? path.join(process.cwd(), ".hermes");
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(path.join(scratch, "usb-performance-test-"));
process.env.HACKRF_WEBUI_DB_PATH = path.join(root, "usb.sqlite");
process.env.HACKRF_WEBUI_CAPTURE_ROOT = path.join(root, "captures");
process.env.HACKRF_WEBUI_SKIP_AI = "1";
process.env.HACKRF_WEBUI_SIMULATOR = "1";
process.env.HACKRF_WEBUI_REPLAY = "1";
process.env.NEXT_PUBLIC_HACKRF_WEBUI_TOKEN = "";
process.env.HACKRF_WEBUI_TOKEN = "disposable-usb-test-token";
process.env.HACKRF_WEBUI_ALLOWED_ORIGINS = "";
after(() => rmSync(root, { recursive: true, force: true }));

const launch = () => import("@/server/usb-performance");
const fixtureId = "ddbf748f-19ac-467a-9df9-775279517ce1";
const competingId = "3278220a-a697-4315-971d-68284468929d";

test("fixed transfer arguments have only an RX sink, bounded samples, and no gain/antenna power", async () => {
  const { usbReceiveArgs } = await launch();
  assert.deepEqual(usbReceiveArgs(), ["-r", "-", "-f", "100000000", "-s", "8000000", "-n", "16000000", "-a", "0", "-p", "0", "-l", "0", "-g", "0"]);
});

test("measurement counts real child bytes and rejects partial output without leaking stderr", async () => {
  const { runUsbReceive } = await launch();
  const child = (script: string) => spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  const result = await runUsbReceive(() => child("setTimeout(() => process.stdout.write(Buffer.alloc(4096)), 30)"), 4096, AbortSignal.timeout(2_000));
  assert.equal(result.bytes, 4096);
  assert.ok(result.elapsedMs >= 30);
  await assert.rejects(runUsbReceive(() => child("process.stderr.write('private-fixture-id');process.stdout.write(Buffer.alloc(20));"), 4096, AbortSignal.timeout(2_000)), { code: "failed" });
});

test("cancellation and timeout kill and reap a live stubborn child before settling", async () => {
  const { runUsbReceive } = await launch();
  for (const action of ["cancelled", "timeout"] as const) {
    const controller = new AbortController();
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);"], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const ready = new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      const result = runUsbReceive(() => child, 999, controller.signal);
      void result.catch(() => {});
      await ready;
      assert.equal(child.exitCode, null);
      if (action === "timeout") setTimeout(() => controller.abort(new DOMException("", "TimeoutError")), 5);
      else controller.abort();
      await assert.rejects(result, { code: action });
      assert.equal(child.signalCode, "SIGKILL");
    } finally { child.kill("SIGKILL"); }
  }
});

test("the production RX command composes with the real process runner without reporting simulator metrics", async () => {
  const { measureUsbThroughput } = await launch();
  const stub = path.join(root, "receive-fixture");
  // Runs only this benign local executable, never the host's HackRF command.
  writeFileSync(stub, `#!/bin/sh
[ "$*" = '-r - -f 100000000 -s 8000000 -n 16000000 -a 0 -p 0 -l 0 -g 0' ] || exit 84
exec /usr/bin/dd if=/dev/zero bs=1000000 count=32 status=none
`, { mode: 0o700 });
  const result = await measureUsbThroughput(stub, false, new AbortController().signal);
  assert.equal(result.source, "usb");
  assert.equal(result.measurement?.sampleRateHz, 8_000_000);
  assert.equal(result.measurement?.bytes, 32_000_000);
  assert.ok(result.measurement && result.measurement.elapsedMs > 0);
  assert.equal(result.measurement.megabytesPerSecond, result.measurement.bytes / result.measurement.elapsedMs / 1_000);
});

test("a simulated disconnection makes the manual test unavailable even when the receiver is idle", async () => {
  const { radioSupervisor } = await import("@/server/radio/supervisor");
  process.env.HACKRF_WEBUI_USB_SIM_SYSFS = path.join(root, "empty-sysfs");
  mkdirSync(process.env.HACKRF_WEBUI_USB_SIM_SYSFS);
  try {
    assert.equal(radioSupervisor.observeHardware().usbLink?.testAvailability, "unavailable");
    await assert.rejects(radioSupervisor.runUsbTest(fixtureId, new AbortController().signal), { code: "unavailable" });
  } finally { delete process.env.HACKRF_WEBUI_USB_SIM_SYSFS; }
});

test("API denies unauthenticated, foreign-origin, query-token and malformed requests before a test can run", async () => {
  const { POST, DELETE } = await import("@/app/api/hardware/usb-test/route");
  const { hackrfDeviceService } = await import("@/server/hackrf-device");
  const url = "http://127.0.0.1/api/hardware/usb-test";
  for (const [headers, suffix, status, id] of [
    [{}, "", 401, fixtureId],
    [{}, "?apiToken=disposable-usb-test-token", 401, fixtureId],
    [{ Authorization: "Bearer incorrect" }, "", 403, fixtureId],
    [{ Authorization: "Bearer disposable-usb-test-token", Origin: "https://example.invalid" }, "", 403, fixtureId],
    [{ Authorization: "Bearer disposable-usb-test-token" }, "", 400, "bad-id"],
  ] as const) {
    for (const [method, handler] of [["POST", POST], ["DELETE", DELETE]] as const) {
      const response = await handler(new Request(url + suffix, { method, headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ id }) }));
      assert.equal(response.status, status);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(hackrfDeviceService.getOwner(), null);
    }
  }
});

const fm = { kind: "fm", module: "fm", controls: { lna: 0, vga: 0, audioGain: 1 }, station: { id: "usb-fm", name: "USB fixture", freqMhz: 100 } } as const;

test("aborting an admitted POST via its request signal releases the test reservation", async () => {
  const { POST } = await import("@/app/api/hardware/usb-test/route");
  const { radioSupervisor } = await import("@/server/radio/supervisor");
  const { hackrfDeviceService } = await import("@/server/hackrf-device");
  const controller = new AbortController();
  const response = POST(new Request("http://127.0.0.1/api/hardware/usb-test", {
    method: "POST", signal: controller.signal,
    headers: { "Content-Type": "application/json", Authorization: "Bearer disposable-usb-test-token" },
    body: JSON.stringify({ id: fixtureId }),
  }));
  try {
    for (let i = 0; i < 10 && hackrfDeviceService.getOwner()?.id !== "usb-test"; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(hackrfDeviceService.getOwner()?.id, "usb-test");
    controller.abort();
    const cancelled = await response;
    assert.equal(cancelled.status, 409);
    assert.equal((await cancelled.json()).code, "cancelled");
    assert.equal(hackrfDeviceService.getOwner(), null);
  } finally { radioSupervisor.cancelUsbTest(fixtureId); await response; }
});

test("the USB test is exclusive against every native owner and a replay-only managed session; managed and direct RX starts cannot replace it", async () => {
  const { radioSupervisor } = await import("@/server/radio/supervisor");
  const { hackrfDeviceService } = await import("@/server/hackrf-device");
  const { hackrfService } = await import("@/server/hackrf");
  for (const id of ["audio", "ais", "adsb"] as const) {
    hackrfDeviceService.claim(id, "fixture");
    try {
      await assert.rejects(radioSupervisor.runUsbTest(fixtureId, new AbortController().signal), { code: "busy" });
      assert.equal(hackrfDeviceService.getOwner()?.id, id);
    } finally { hackrfDeviceService.release(id); }
  }
  const replay = await radioSupervisor.createSession({ kind: "ais", module: "ais" });
  try {
    assert.equal(hackrfDeviceService.getOwner(), null);
    await assert.rejects(radioSupervisor.runUsbTest(fixtureId, new AbortController().signal), { code: "busy" });
    assert.equal(radioSupervisor.listSessions()[0]?.id, replay.id);
  } finally { await radioSupervisor.stopAllSessions(); }
  const result = radioSupervisor.runUsbTest(fixtureId, new AbortController().signal);
  void result.catch(() => {});
  try {
    const radio = radioSupervisor.createSession(fm);
    void radio.catch(() => {});
    await assert.rejects(radio, /USB throughput test/);
    assert.equal(hackrfDeviceService.getOwner()?.id, "usb-test");
    assert.equal(radioSupervisor.cancelUsbTest(competingId), false);
    await assert.rejects(radioSupervisor.runUsbTest(competingId, new AbortController().signal), { code: "busy" });
    await assert.rejects(hackrfService.startWfmStream({ freqHz: 100_000_000, label: "test", lna: 0, vga: 0, audioGain: 1 }, new AbortController().signal), /USB throughput test/);
    assert.equal(radioSupervisor.cancelUsbTest(fixtureId), true);
    await assert.rejects(result, { code: "cancelled" });
    assert.equal(hackrfDeviceService.getOwner(), null);
    const next = await radioSupervisor.createSession(fm);
    assert.equal(next.kind, "fm");
  } finally {
    radioSupervisor.cancelUsbTest(fixtureId);
    await result.catch(() => {});
    await radioSupervisor.stopAllSessions();
  }
});

test("link history retains the observed 480 → disconnect → 12 → 480 sequence without duplicate samples, including after recorder restart", async () => {
  const { sqliteDb } = await import("@/server/db/client");
  const { createReceiverActivityHistory } = await import("@/server/radio/activity-history");
  const { readActivitySummary } = await import("@/server/activity-summary");
  const rootSysfs = path.join(root, "sysfs-history");
  const node = path.join(rootSysfs, "1-1");
  mkdirSync(node, { recursive: true });
  const { readUsbLink } = await import("@/server/usb-link");
  const set = (speed: number, devnum: number) => {
    mkdirSync(node, { recursive: true });
    for (const [name, value] of Object.entries({ speed, devnum, idVendor: "1d50", idProduct: "6089" })) writeFileSync(path.join(node, name), String(value));
  };
  const from = Date.now() + 1_000;
  let now = from;
  let history = createReceiverActivityHistory(sqliteDb, () => ++now);
  const observe = () => history.observeUsbLink({ ...readUsbLink(rootSysfs).link, source: "simulator" });
  set(480, 1);
  observe(); observe();
  rmSync(node, { recursive: true });
  observe(); observe();
  set(12, 2);
  observe(); observe();
  history = createReceiverActivityHistory(sqliteDb, () => ++now);
  observe();
  set(480, 3);
  observe(); observe();
  const summary = readActivitySummary(sqliteDb, String(from), now + 1);
  assert.deepEqual(summary?.receiver.usbLinkTransitions?.map(({ state, speedMbps, source }) => ({ state, speedMbps, source })), [
    { state: "high-speed", speedMbps: 480, source: "simulator" },
    { state: "degraded", speedMbps: 12, source: "simulator" },
    { state: "disconnected", speedMbps: null, source: "simulator" },
    { state: "high-speed", speedMbps: 480, source: "simulator" },
  ]);
});
