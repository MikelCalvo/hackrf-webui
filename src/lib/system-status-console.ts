import type { HostMetrics, ReceiverActivity, StatusEvent, SystemStatus } from "@/lib/system-status";

export const STATUS_INTERVAL_MS = 4_000;

export const STATUS_MODULES = {
  fm: "FM", pmr: "PMR", airband: "Airband", maritime: "Maritime", morse: "Morse",
  ais: "AIS", adsb: "ADS-B", usb: "USB", receiver: "Receiver", host: "Host", storage: "Storage",
} as const satisfies Record<StatusEvent["module"], string>;

export const STATUS_SEVERITIES = { info: "Info", warning: "Warning", error: "Error" } as const satisfies Record<StatusEvent["severity"], string>;

const sessionModules = ["fm", "pmr", "airband", "maritime", "morse", "ais", "adsb"] as const;
const sessionStates = ["starting", "tuning", "settling", "monitoring", "active", "locked", "stopping", "stopped", "error"] as const;
const rdsStates = ["idle", "listening", "decoded", "paused"] as const;
const decoderStates = ["stopped", "starting", "running", "error"] as const;

function member<const T extends string>(value: unknown, values: readonly T[]): T | null {
  return typeof value === "string" && values.includes(value as T) ? value as T : null;
}

export function finite(value: unknown, min = -Infinity, max = Infinity): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function verifiedVersion(value: unknown, pattern: RegExp): string | null {
  return typeof value === "string" && value.length <= 48 && pattern.test(value) ? value : null;
}

export function sessionDuration(sampledAt: number, startedAt: string): number | null {
  if (typeof startedAt !== "string") return null;
  const elapsed = sampledAt - Date.parse(startedAt);
  return Number.isFinite(elapsed) && elapsed >= 0 ? Math.floor(elapsed / 1_000) : null;
}

export function hasCurrentSignal(session: ReceiverActivity) {
  return session.state === "active" || session.state === "locked" || session.state === "monitoring";
}

export function currentSignal(session: ReceiverActivity) {
  const receiving = hasCurrentSignal(session);
  return {
    snrDb: receiving ? finite(session.snrDb) : null,
    levelDbfs: receiving ? finite(session.levelDbfs) : null,
    clipRate: receiving ? finite(session.clipRate, 0, 1) : null,
    rds: receiving ? member(session.rds, rdsStates) : null,
  };
}

// Construct a new, narrow schema from scalars only. Never copy a response subtree or diagnostic text.
export function buildSafeStatusReport(status: SystemStatus) {
  const { host, hardware } = status;
  const { battery } = host;
  const link = hardware.usbLink;
  return {
    schemaVersion: 1,
    sampledAt: count(status.sampledAt),
    version: verifiedVersion(status.version, /^\d{1,5}\.\d{1,5}\.\d{1,5}$/u),
    node: verifiedVersion(status.node, /^v\d{1,5}\.\d{1,5}\.\d{1,5}$/u),
    platform: member(status.platform, ["linux", "darwin", "win32", "freebsd", "openbsd", "netbsd", "sunos", "aix", "android", "haiku", "cygwin"]),
    arch: member(status.arch, ["arm", "arm64", "ia32", "x64", "loong64", "mips", "mipsel", "ppc", "ppc64", "riscv64", "s390", "s390x"]),
    release: verifiedVersion(status.release, /^\d{1,6}\.\d{1,6}(?:\.\d{1,6}){0,2}(?:(?:-arch\d{1,4}-\d{1,4})|(?:-\d{1,6}-(?:generic|lowlatency|virtual)))?$/u),
    cpus: count(status.cpus),
    simulator: bool(status.simulator),
    replay: bool(status.replay),
    host: {
      cpuPercent: finite(host.cpuPercent, 0, 100),
      totalBytes: count(host.totalBytes),
      availableBytes: count(host.availableBytes),
      temperatureC: finite(host.temperatureC),
      uptimeSeconds: finite(host.uptimeSeconds, 0),
      mainsOnline: bool(host.mainsOnline),
      battery: battery ? {
        percent: finite(battery.percent, 0, 100),
        state: member(battery.state, ["charging", "discharging", "full", "idle", "unknown"]),
      } : null,
    },
    hardware: {
      state: member(hardware.state, ["connected", "disconnected", "cli-missing", "binary-missing", "ffmpeg-missing", "error"]),
      usbLink: link ? {
        state: member(link.state, ["high-speed", "degraded", "disconnected", "unknown"]),
        source: member(link.source, ["usb", "simulator"]),
        speedMbps: finite(link.speedMbps, 0),
        testAvailability: member(link.testAvailability, ["available", "busy", "running", "unavailable"]),
      } : null,
    },
    sessions: status.sessions.flatMap((session) => {
      const sessionModule = member(session.module, sessionModules);
      const state = member(session.state, sessionStates);
      if (!sessionModule || !state) return [];
      const receiving = hasCurrentSignal(session);
      return [{ module: sessionModule, state, durationSeconds: sessionDuration(status.sampledAt, session.startedAt),
        lna: receiving ? finite(session.lna) : null, vga: receiving ? finite(session.vga) : null,
        audioGain: receiving ? finite(session.audioGain) : null, ...currentSignal(session),
        scanning: bool(session.scanning), recording: receiving ? bool(session.recording) : null }];
    }),
    clients: count(status.clients),
    ais: member(status.ais, decoderStates),
    adsb: member(status.adsb, decoderStates),
    historyAvailable: bool(status.historyAvailable),
    alerts: status.alerts.flatMap((event) => {
      const eventModule = member(event.module, Object.keys(STATUS_MODULES));
      const severity = member(event.severity, Object.keys(STATUS_SEVERITIES));
      return eventModule && severity ? [{ module: eventModule, severity }] : [];
    }),
  };
}

export function memoryUsage(host: HostMetrics) {
  const total = finite(host.totalBytes, 1);
  const available = finite(host.availableBytes, 0);
  if (total === null || available === null || available > total) return null;
  const usedBytes = total - available;
  return { usedBytes, percent: usedBytes / total * 100 };
}

export type HostSample = { at: number; cpu: number | null; ram: number | null; temperature: number | null };
export type SeriesPoint = { at: number; value: number | null };

export function appendHostSample(history: HostSample[], at: number, host: HostMetrics | null): HostSample[] {
  if (at <= (history.at(-1)?.at ?? -Infinity)) return history;
  return [...history, {
    at, cpu: finite(host?.cpuPercent, 0, 100), ram: host ? memoryUsage(host)?.percent ?? null : null,
    temperature: finite(host?.temperatureC),
  }].filter((point) => point.at >= at - STATUS_INTERVAL_MS * 59).slice(-60);
}

export function splitSeries(points: SeriesPoint[]) {
  const segments: { at: number; value: number }[][] = [];
  let segment: typeof segments[number] | undefined;
  let previousAt: number | undefined;
  for (const { at, value } of points) {
    if (value === null) segment = undefined;
    else {
      if (!segment || (previousAt !== undefined && at - previousAt > STATUS_INTERVAL_MS * 2)) {
        segment = [];
        segments.push(segment);
      }
      segment.push({ at, value });
    }
    previousAt = at;
  }
  return segments;
}
