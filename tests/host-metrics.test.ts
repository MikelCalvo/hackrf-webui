import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

async function metrics() {
  assert.ok(existsSync("src/server/host-metrics.ts"), "status needs a host sampler");
  return import("@/server/host-metrics");
}

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "host-metrics-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (name: string, value: string) => {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${value}\n`);
  };
  return { root, put };
}

test("host utilization uses adjacent samples, not a load average or an assumed 0%", async () => {
  const { cpuPercent } = await metrics();
  const a = { total: 240, idle: 20 };
  assert.equal(cpuPercent(null, a), null);
  assert.equal(cpuPercent(a, a), null);
  assert.equal(cpuPercent(a, { total: 340, idle: 95 }), 25);
  assert.equal(cpuPercent(a, { total: 340, idle: 120 }), 0);
  assert.equal(cpuPercent(a, { total: 340, idle: 20 }), 100);
  assert.equal(cpuPercent(a, { total: 20, idle: 5 }), null);
  assert.equal(cpuPercent(a, { total: 340, idle: 135 }), null);
});

test("Linux reads MemAvailable, package temperature and mains independently of USB power supplies", async (t) => {
  const { readLinuxMetrics } = await metrics();
  const { root, put } = fixture(t);
  put("proc/meminfo", "MemTotal: 50000 kB\nMemFree: 44 kB\nMemAvailable:       32000 kB");
  put("sys/class/thermal/thermal_zone0/type", "acpitz");
  put("sys/class/thermal/thermal_zone0/temp", "90000");
  put("sys/class/thermal/thermal_zone1/type", "x86_pkg_temp");
  put("sys/class/thermal/thermal_zone1/temp", "45321");
  const supply = "sys/class/power_supply/";
  put(supply + "AC/type", "Mains");
  put(supply + "AC/online", "0");
  put(supply + "USB/type", "USB");
  put(supply + "USB/online", "1");
  put(supply + "BAT0/type", "Battery");
  put(supply + "BAT0/status", "Discharging");
  put(supply + "BAT0/capacity", "0");
  put(supply + "mouse/type", "Battery");
  put(supply + "mouse/scope", "Device");
  put(supply + "mouse/capacity", "100");
  assert.deepEqual(await readLinuxMetrics(root), {
    availableBytes: 32_000 * 1024, temperatureC: 45.3,
    mainsOnline: false, battery: { percent: 0, state: "discharging" },
  });
  put(supply + "AC/online", "1");
  put(supply + "BAT0/status", "Charging");
  put(supply + "BAT0/capacity", "76");
  const charging = await readLinuxMetrics(root);
  assert.equal(charging.mainsOnline, true);
  assert.deepEqual(charging.battery, { percent: 76, state: "charging" });
});

test("missing sensors, peripheral batteries and invalid numbers never appear as server readings", async (t) => {
  const { readLinuxMetrics } = await metrics();
  const { root, put } = fixture(t);
  const unavailable = { availableBytes: null, temperatureC: null, mainsOnline: null, battery: null };
  assert.deepEqual(await readLinuxMetrics(root), unavailable);
  put("sys/class/thermal/thermal_zone0/type", "cpu-thermal");
  put("sys/class/thermal/thermal_zone0/temp", "-273150");
  put("sys/class/power_supply/keyboard/type", "Battery");
  put("sys/class/power_supply/keyboard/scope", "Device");
  put("sys/class/power_supply/keyboard/capacity", "75");
  put("proc/meminfo", "MemAvailable: bogus kB");
  assert.deepEqual(await readLinuxMetrics(root), unavailable);
  put("sys/class/hwmon/hwmon1/name", "k10temp");
  put("sys/class/hwmon/hwmon1/temp1_input", "51000");
  put("sys/class/hwmon/hwmon1/temp1_label", "Tctl");
  put("sys/class/power_supply/BAT0/type", "Battery");
  put("sys/class/power_supply/BAT0/capacity", "105");
  put("sys/class/power_supply/BAT0/status", "unknown private data");
  assert.deepEqual(await readLinuxMetrics(root), { ...unavailable, temperatureC: 51,
    battery: { percent: null, state: "unknown" } });
});

test("mains stays observable independently of a missing or removed laptop battery", async (t) => {
  const { readLinuxMetrics } = await metrics();
  const { root, put } = fixture(t);
  const dir = "sys/class/power_supply/";
  put(dir + "AC/type", "Mains");
  put(dir + "AC/online", "1");
  const plugged = await readLinuxMetrics(root);
  assert.equal(plugged.battery, null);
  assert.equal(plugged.mainsOnline, true);
  put(dir + "BAT0/type", "Battery");
  put(dir + "BAT0/present", "0");
  put(dir + "AC/online", "0");
  const unplugged = await readLinuxMetrics(root);
  assert.equal(unplugged.battery, null);
  assert.equal(unplugged.mainsOnline, false);
  put(dir + "AC/online", "?");
  assert.equal((await readLinuxMetrics(root)).mainsOnline, null);
});
