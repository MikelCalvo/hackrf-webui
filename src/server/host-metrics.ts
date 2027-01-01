import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { HostMetrics } from "@/lib/system-status";

type CpuTime = { total: number; idle: number };

export function cpuPercent(previous: CpuTime | null, current: CpuTime): number | null {
  if (!previous) return null;
  const elapsed = current.total - previous.total;
  const idle = current.idle - previous.idle;
  if (!(elapsed > 0 && idle >= 0 && idle <= elapsed)) return null;
  return Math.round(1000 * (elapsed - idle) / elapsed) / 10;
}

// Only fixed host files and kernel-supplied class names, never request paths.
async function text(dir: string, field: string) {
  try { return (await readFile(path.join(/*turbopackIgnore: true*/ dir, field), "utf8")).trim(); }
  catch { return ""; }
}

async function devices(root: string, family: string, pattern: RegExp) {
  const base = path.join(/*turbopackIgnore: true*/ root, "sys/class", family);
  try {
    const names = await readdir(/*turbopackIgnore: true*/ base);
    return names.filter(name => pattern.test(name)).sort().slice(0, 64).map(name => path.join(base, name));
  } catch { return []; }
}

async function powerStatus(root: string): Promise<Pick<HostMetrics, "battery" | "mainsOnline">> {
  const supplies = await devices(root, "power_supply", /./);
  const types = await Promise.all(supplies.map(async dir => ({
    dir, type: await text(dir, "type"), scope: await text(dir, "scope"),
  })));
  const system = types.filter(({ scope }) => scope !== "Device");
  const mains = await Promise.all(system.filter(({ type }) => type === "Mains").map(({ dir }) => text(dir, "online")));
  const mainsOnline = mains.includes("1") ? true : mains.length && mains.every(value => value === "0") ? false : null;
  const batteries = system.filter(({ type }) => type === "Battery");
  for (const { dir } of batteries) {
    if (await text(dir, "present") === "0") continue;
    const [capacity, status] = await Promise.all([text(dir, "capacity"), text(dir, "status")]);
    const battery: HostMetrics["battery"] = {
      percent: /^\d{1,3}$/.test(capacity) && Number(capacity) <= 100 ? Number(capacity) : null,
      state: status === "Charging" ? "charging" : status === "Discharging" ? "discharging" :
        status === "Full" ? "full" : status === "Not charging" ? "idle" : "unknown",
    };
    return { mainsOnline, battery };
  }
  return { mainsOnline, battery: null };
}

async function cpuTemperature(root: string) {
  const read = async (dir: string, key: string) => {
    const raw = await text(dir, key);
    if (!/^-?\d+$/.test(raw)) return null;
    const value = Number(raw);
    return value >= -40_000 && value <= 150_000 ? Math.round(value / 100) / 10 : null;
  };
  // Avoid treating a Wi-Fi, disk or generic ACPI zone as a CPU reading.
  const zones = await devices(root, "thermal", /^thermal_zone\d+$/);
  const temperatures = await Promise.all(zones.map(async dir => {
    if (/^(x86_pkg_temp|cpu[-_]thermal|cpu-therm|cpu\d*)$/i.test(await text(dir, "type"))) return read(dir, "temp");
    return null;
  }));
  const values = temperatures.filter(v => v !== null);
  if (values.length) return Math.max(...values);
  const sensors = await devices(root, "hwmon", /^hwmon\d+$/);
  const packages = await Promise.all(sensors.map(async dir => {
    if (!/^(coretemp|k10temp|zenpower)$/.test(await text(dir, "name"))) return null;
    const label = await text(dir, "temp1_label");
    return /^(Package id \d+|Tctl|Tdie)$/i.test(label) ? read(dir, "temp1_input") : null;
  }));
  const valid = packages.filter(v => v !== null);
  return valid.length ? Math.max(...valid) : null;
}

export async function readLinuxMetrics(root = "/") {
  const [power, temperatureC, meminfo] = await Promise.all([
    powerStatus(root), cpuTemperature(root), text(root, "proc/meminfo"),
  ]);
  const kib = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo)?.[1];
  const bytes = Number(kib) * 1024;
  return { ...power, temperatureC, availableBytes: Number.isSafeInteger(bytes) ? bytes : null };
}

let baseline: { time: CpuTime; cores: number; at: number } | null = null;
let cached: { at: number; sample: Promise<{ host: HostMetrics; cpus: number }> } | null = null;

async function sampleHost(at: number) {
  const cpus = os.cpus();
  const time = cpus.reduce((sum, { times: t }) => ({ idle: sum.idle + t.idle,
    total: sum.total + t.idle + t.sys + t.user + t.nice + t.irq }), { idle: 0, total: 0 });
  const previous = baseline && baseline.cores === cpus.length && at - baseline.at < 30_000 ? baseline.time : null;
  baseline = { time, cores: cpus.length, at };
  const totalBytes = os.totalmem() || null;
  const metrics = process.platform === "linux" ? await readLinuxMetrics()
    : { availableBytes: os.freemem(), temperatureC: null, mainsOnline: null, battery: null };
  const host: HostMetrics = {
    ...metrics, uptimeSeconds: Math.floor(os.uptime()), cpuPercent: cpuPercent(previous, time), totalBytes,
    availableBytes: totalBytes && metrics.availableBytes !== null && metrics.availableBytes <= totalBytes ? metrics.availableBytes : null,
  };
  return { host, cpus: cpus.length };
}

export function hostMetrics() {
  const at = performance.now();
  if (!cached || at - cached.at >= 1_000) cached = { at, sample: sampleHost(at) };
  return cached.sample;
}
