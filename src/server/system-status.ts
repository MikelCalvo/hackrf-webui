import type Database from "better-sqlite3";
import { ACTIVITY_MAX_WINDOW_MS, isActivityTimestamp } from "@/lib/activity-summary";
import type { RadioSessionSnapshot } from "@/lib/radio-session";
import { estimateFmQuality } from "@/lib/reception-quality";
import type { ReceiverActivity, StatusEvent, SystemStatus } from "@/lib/system-status";
import type { HardwareStatus, StreamSessionSnapshot } from "@/lib/types";

function fresh(at: string, now: number, maxAgeMs: number) {
  const age = now - Date.parse(at);
  return age >= 0 && age <= maxAgeMs;
}

export function receiverActivity(s: RadioSessionSnapshot, stream: StreamSessionSnapshot | null, now: number): ReceiverActivity {
  const activity: ReceiverActivity = {
    module: s.module, state: s.state, startedAt: s.startedAt, freqHz: null,
    lna: null, vga: null, audioGain: null, levelDbfs: null, snrDb: null, clipRate: null,
    rds: "idle", recording: false, scanning: false,
  };
  if (s.kind === "ais" || s.kind === "adsb") {
    if (s.state === "active" && s.runtime.state === "running") activity.freqHz = s.runtime.centerFreqHz;
    return activity;
  }
  activity.scanning = s.kind === "fm" ? Boolean(s.scan || s.seeking) : s.mode === "scan";
  if (s.kind === "fm") activity.rds = "paused";
  if (!stream || stream.id !== s.streamId || stream.phase !== "running" || stream.pendingFreqHz !== null
    || !["active", "monitoring", "locked"].includes(s.state)) return activity;
  // Survey probes and pending dial changes are not a confirmed live frequency.
  const dial = s.kind === "fm" ? s.activeStation : s.activeChannel;
  if (!dial || stream.freqHz !== Math.round(dial.freqMhz * 1e6)
    || (s.kind === "fm" ? activity.scanning || s.pendingStation || !s.audioAvailable : s.pendingChannel)) return activity;
  activity.freqHz = stream.freqHz;
  activity.lna = stream.lna;
  activity.vga = stream.vga;
  activity.audioGain = stream.audioGain;
  activity.recording = s.kind !== "fm" && s.recording;
  if (s.kind === "fm") {
    activity.rds = s.rds && s.rds.freqHz === stream.freqHz && fresh(s.rds.updatedAt, now, 6_000) ? "decoded" : "listening";
  }
  const phaseStart = Date.parse(stream.phaseSince);
  const level = s.telemetry && Date.parse(s.telemetry.updatedAt) >= phaseStart ? s.telemetry : null;
  // RF level and clipping are common to all audio modes. The SNR bandwidth is WFM only.
  const spectrum = s.kind === "fm" && s.spectrum && Date.parse(s.spectrum.updatedAt) >= phaseStart ? s.spectrum : null;
  const quality = estimateFmQuality(spectrum, level, stream.freqHz, now);
  activity.levelDbfs = quality?.levelDbfs ?? null;
  activity.snrDb = quality?.snrDb ?? null;
  activity.clipRate = quality?.clipRate ?? null;
  return activity;
}

const checkUsb = "Check the cable and port, then reconnect when the receiver is idle.";
const checkDecoder = "Check the decoder binary and stop competing receivers before restarting.";
const reduceGain = "Reduce LNA or VGA gain and check the clipping indicator again.";

export function currentAlerts(status: Omit<SystemStatus, "alerts">): StatusEvent[] {
  const { host, hardware, sampledAt: atMs } = status;
  const alerts: StatusEvent[] = [];
  function add(module: StatusEvent["module"], severity: StatusEvent["severity"], title: string, advice: string) {
    alerts.push({ atMs, module, severity, title, advice });
  }
  if (hardware.usbLink?.state === "degraded") add("usb", "warning", "USB link below High-Speed", checkUsb);
  if (hardware.usbLink?.state === "disconnected" || hardware.state === "disconnected") {
    add("usb", "error", "HackRF disconnected", checkUsb);
  }
  if (hardware.state !== "connected" && hardware.state !== "disconnected") {
    const problems = { "cli-missing": "HackRF tools missing", "binary-missing": "Native receiver missing",
      "ffmpeg-missing": "FFmpeg missing", error: "Hardware unavailable" };
    add("receiver", "error", problems[hardware.state], "Open Runtime diagnostics and verify the receiver dependencies.");
  }
  if (host.battery?.state === "discharging" && host.battery.percent !== null && host.battery.percent <= 20) {
    add("host", host.battery.percent <= 10 ? "error" : "warning", "Battery running low", "Connect the server to power before a long recording.");
  }
  if (host.temperatureC !== null && host.temperatureC >= 90) {
    add("host", "warning", "High CPU temperature", "Check ventilation and reduce sustained load.");
  }
  for (const s of status.sessions) {
    if (s.state === "error" && s.module !== "ais" && s.module !== "adsb") add(s.module, "error", "Receiver session failed", checkUsb);
    if (s.clipRate !== null && s.clipRate >= 0.001) add(s.module, "warning", "Receiver clipping", reduceGain);
  }
  if (status.ais === "error") add("ais", "error", "AIS decoder failed", checkDecoder);
  if (status.adsb === "error") add("adsb", "error", "ADS-B decoder failed", checkDecoder);
  return alerts;
}

export function publicHardware(s: HardwareStatus): SystemStatus["hardware"] {
  const link = s.usbLink;
  const connected = link?.state !== "disconnected" && s.state !== "disconnected";
  return {
    state: s.state, product: connected ? s.product : "", hardware: connected ? s.hardware : "",
    firmware: connected ? s.firmware : "",
    usbLink: link ? {
      source: link.source, state: link.state, speedMbps: link.speedMbps, sampleRateHz: link.sampleRateHz,
      nominalBytesPerSecond: link.nominalBytesPerSecond, testAvailability: link.testAvailability,
      ...(link.testUnavailableReason ? { testUnavailableReason: link.testUnavailableReason } : {}),
    } : null,
  };
}

type HistoryRow = { atMs: number; module: string; mode: string; status: string; endedAt: number | null };
const modules = ["fm", "airband", "maritime", "pmr", "morse", "ais", "adsb", "receiver"] as const;

// Read only the recorder's fixed enums. Never render notes, logs or arbitrary DB values.
export function recentStatus(db: Database.Database, now: number, simulator: boolean): Pick<SystemStatus, "events" | "historyAvailable"> {
  try {
    const rows = db.prepare(`SELECT started_at_ms AS atMs, ended_at_ms AS endedAt, module, mode, status
      FROM scan_runs WHERE started_at_ms BETWEEN ? AND ? AND
      ((mode = 'receiver-activity-v1:usb-link' AND module = ?) OR
      mode IN ('receiver-activity-v1:issue', 'receiver-activity-v1:observed'))
      ORDER BY started_at_ms DESC, rowid DESC LIMIT 100`).all(now - ACTIVITY_MAX_WINDOW_MS, now,
      simulator ? "simulator" : "usb") as HistoryRow[];
    const events: StatusEvent[] = [];
    for (const row of rows) {
      const { atMs, status } = row;
      if (!isActivityTimestamp(atMs)) continue;
      if (row.mode === "receiver-activity-v1:usb-link") {
        const title = row.module === "simulator" ? "Simulated USB" : "USB";
        if (status === "high-speed:480") events.push({ atMs, module: "usb", severity: "info", title: `${title} · 480 Mb/s`, advice: null });
        if (status === "disconnected:") events.push({ atMs, module: "usb", severity: "error", title: `${title} disconnected`, advice: checkUsb });
        if (status === "degraded:12" || status === "degraded:1.5") events.push({ atMs, module: "usb", severity: "warning",
          title: `${title} · ${status.split(":")[1]} Mb/s`, advice: checkUsb });
        continue;
      }
      const channel = modules.find(m => m === row.module);
      if (!channel) continue;
      if (row.mode === "receiver-activity-v1:observed" && status === "observed") {
        events.push({ atMs, module: channel, severity: "info", title: "Reception observed", advice: null });
        if (isActivityTimestamp(row.endedAt) && row.endedAt > atMs && row.endedAt <= now) {
          events.push({ atMs: row.endedAt, module: channel, severity: "info", title: "Reception interval ended", advice: null });
        }
      } else if (status === "stream-loss" || status === "disconnection" || status === "error") {
        events.push({ atMs, module: channel, severity: "error", title: status === "stream-loss" ? "Stream lost" :
          status === "disconnection" ? "Device disconnected" : "Receiver error", advice: status === "error" ? checkDecoder : checkUsb });
      }
    }
    return { events: events.sort((a,b) => b.atMs - a.atMs).slice(0, 100), historyAvailable: true };
  } catch { return { events: [], historyAvailable: false }; }
}
