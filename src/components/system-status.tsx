"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { apiFetch } from "@/lib/api-client";
import {
  appendHostSample, buildSafeStatusReport, currentSignal, finite, hasCurrentSignal, memoryUsage, sessionDuration, splitSeries,
  STATUS_INTERVAL_MS, STATUS_MODULES, STATUS_SEVERITIES, type HostSample, type SeriesPoint,
} from "@/lib/system-status-console";
import type { ReceiverActivity, SystemStatus as Status } from "@/lib/system-status";
import { usbLinkStateLabel } from "@/lib/usb-link";
import "./system-status.css";

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const dateTime = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" });
const decimal = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const frequency = new Intl.NumberFormat("en", { maximumFractionDigits: 6 });
const unavailable = "Unavailable";

function isStatus(value: unknown): value is Status {
  // Reject other response envelopes before replacing the current reading.
  const sample = value as Partial<Status> | null;
  return !!sample && finite(sample.sampledAt, 0, 8.64e15) !== null && !!sample.host && !!sample.hardware
    && Array.isArray(sample.sessions) && Array.isArray(sample.alerts) && Array.isArray(sample.events);
}

function useLiveStatus() {
  const [reading, setReading] = useState<{ sample: Status | null; history: HostSample[]; failed: boolean }>({ sample: null, history: [], failed: false });
  const [paused, setPaused] = useState(false);
  const [pending, setPending] = useState(false);
  const request = useRef<AbortController | null>(null);

  const refresh = useCallback(async (manual = false) => {
    if (document.visibilityState === "hidden") return;
    if (request.current && !manual) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await apiFetch("/api/runtime/status", { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error("Status unavailable");
      const sample: unknown = await response.json();
      if (!isStatus(sample)) throw new Error("Unexpected status response");
      const receivedAt = performance.now();
      if (request.current === controller) {
        setReading((previous) => ({ sample, failed: false,
          history: previous.sample?.sampledAt === sample.sampledAt ? previous.history : appendHostSample(previous.history, receivedAt, sample.host),
        }));
      }
    } catch {
      if (request.current === controller) {
        const receivedAt = performance.now();
        setReading((previous) => ({ sample: null, failed: true, history: appendHostSample(previous.history, receivedAt, null) }));
      }
    } finally {
      window.clearTimeout(timeout);
      if (request.current === controller) {
        request.current = null;
        setPending(false);
      }
    }
  }, []);

  useEffect(() => {
    const cancel = () => {
      const current = request.current;
      request.current = null;
      current?.abort();
    };
    const visibility = () => {
      const hidden = document.visibilityState === "hidden";
      setPaused(hidden);
      if (hidden) {
        cancel();
        setPending(false);
        const at = performance.now();
        setReading((previous) => ({ sample: null, failed: false, history: appendHostSample(previous.history, at, null) }));
      } else void refresh();
    };
    visibility();
    const timer = window.setInterval(() => void refresh(), STATUS_INTERVAL_MS);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      cancel();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [refresh]);

  return { ...reading, paused, pending, refresh };
}

function Icon({ name }: { name: "pulse" | "refresh" | "download" | "arrow" | "alert" }) {
  const paths = {
    pulse: "M2 12h4l3-7 4 14 3-7h6",
    refresh: "M20 11a8 8 0 1 0-2 6m2-12v6h-6",
    download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
    arrow: "M7 17 17 7M7 7h10v10",
    alert: "M12 8v5m0 3v.1M3 19 12 3l9 16H3Z",
  };
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

function pretty(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1).replaceAll("-", " ");
}

function measure(value: number | null, unit: string, formatter = decimal) {
  return value === null ? unavailable : `${formatter.format(value)}${unit}`;
}

function duration(seconds: number | null) {
  if (seconds === null) return unavailable;
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds / 3_600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  return days ? `${days}d ${hours}h ${minutes}m` : hours ? `${hours}h ${minutes}m` : `${minutes}m ${Math.floor(seconds) % 60}s`;
}

function Time({ at, full = false }: { at: number; full?: boolean }) {
  const value = new Date(at);
  if (!Number.isFinite(value.getTime())) return <>{unavailable}</>;
  return <time dateTime={value.toISOString()} title={dateTime.format(value)}>{(full ? dateTime : clock).format(value)}</time>;
}

function Chip({ tone = "neutral", children }: { tone?: string; children: ReactNode }) {
  return <span className="ss-chip" data-tone={tone}>{children}</span>;
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

function Sparkline({ points, range, label }: { points: SeriesPoint[]; range?: [number, number]; label: string }) {
  const segments = splitSeries(points);
  if (!segments.length) return <div className="ss-spark ss-spark-empty" aria-hidden="true" />;
  const values = segments.flat().map(({ value }) => value);
  const [min, max] = range ?? [Math.min(...values) - 2, Math.max(...values) + 2];
  const earliest = points[0].at;
  const span = Math.max(STATUS_INTERVAL_MS, points[points.length - 1].at - earliest);
  const x = (at: number) => 3 + (at - earliest) / span * 194;
  const y = (value: number) => 31 - (value - min) / (max - min) * 28;
  return (
    <svg className="ss-spark" viewBox="0 0 200 34" preserveAspectRatio="none" role="img" aria-label={`${label} recent readings, missing samples shown as gaps`}>
      <path className="ss-spark-grid" d="M0 5H200M0 17H200M0 29H200M40 0V34M80 0V34M120 0V34M160 0V34" />
      {segments.map((segment) => segment.length === 1
        ? <circle key={segment[0].at} cx={x(segment[0].at)} cy={y(segment[0].value)} r="2" />
        : <polyline key={segment[0].at} points={segment.map(({ at, value }) => `${x(at)},${y(value)}`).join(" ")} />)}
    </svg>
  );
}

function Host({ sample, history }: { sample: Status | null; history: HostSample[] }) {
  const host = sample?.host;
  const memory = host ? memoryUsage(host) : null;
  const battery = host?.battery;
  const mains = host?.mainsOnline == null ? null : host.mainsOnline ? "External power connected" : "External power disconnected";
  const rows = [
    { key: "cpu", label: "CPU load", value: measure(finite(host?.cpuPercent, 0, 100), "%"), detail: sample ? `${sample.cpus} logical CPUs` : null, range: [0, 100] },
    { key: "ram", label: "RAM used", value: measure(memory?.percent ?? null, "%"), detail: memory && host?.totalBytes ? `${decimal.format(memory.usedBytes / 1024 ** 3)} / ${decimal.format(host.totalBytes / 1024 ** 3)} GiB` : null, range: [0, 100] },
    { key: "temperature", label: "Temperature", value: measure(finite(host?.temperatureC), " °C"), detail: null },
  ] as const;
  return (
    <section className="ss-panel ss-host" aria-labelledby="ss-host-heading">
      <div className="ss-panel-heading"><h2 id="ss-host-heading">Host telemetry</h2><span className="ss-tag">Last 4 min</span></div>
      <dl className="ss-traces">
        {rows.map(({ key, label, value, detail, ...rest }) => (
          <div className="ss-trace" key={key} data-metric={key}>
            <dt>{label}</dt>
            <dd><strong>{value}</strong>{detail && <span>{detail}</span>}</dd>
            <Sparkline label={label} range={"range" in rest ? [...rest.range] : undefined} points={history.map((point) => ({ at: point.at, value: point[key] }))} />
          </div>
        ))}
      </dl>
      <dl className="ss-facts ss-host-facts">
        <Metric label="Uptime">{duration(finite(host?.uptimeSeconds, 0))}</Metric>
        <Metric label="Power">{battery ? `${battery.state === "unknown" ? "Battery state unknown" : pretty(battery.state)}${battery.percent === null ? "" : ` · ${measure(finite(battery.percent, 0, 100), "%")}`}` : mains ?? unavailable}
          {battery && mains && <small>{mains}</small>}</Metric>
      </dl>
      <div className="ss-host-runtime">
        <span>{sample ? `${({ linux: "Linux", darwin: "macOS", win32: "Windows" } as Record<string, string>)[sample.platform] ?? sample.platform} ${sample.release} · ${sample.arch}` : "OS unavailable"}</span>
        <span>{sample ? `WebUI ${sample.version} · Node ${sample.node}` : "Versions unavailable"}</span>
      </div>
    </section>
  );
}

function ReceiverSession({ session, sampledAt }: { session: ReceiverActivity; sampledAt: number }) {
  const signal = currentSignal(session);
  const tuned = hasCurrentSignal(session);
  return (
    <div className="ss-session">
      <div className="ss-session-heading">
        <h3>{STATUS_MODULES[session.module]}</h3>
        <Chip tone={session.state === "error" ? "error" : tuned ? "good" : "neutral"}>{pretty(session.state)}</Chip>
        <span className="ss-session-time">{duration(sessionDuration(sampledAt, session.startedAt))}</span>
      </div>
      <div className="ss-frequency">{measure(tuned && session.freqHz !== null ? finite(session.freqHz / 1e6, 0) : null, " MHz", frequency)}</div>
      <dl className="ss-facts ss-gains">
        <Metric label="LNA">{measure(tuned ? finite(session.lna) : null, " dB")}</Metric>
        <Metric label="VGA">{measure(tuned ? finite(session.vga) : null, " dB")}</Metric>
        <Metric label="Audio gain">{measure(tuned ? finite(session.audioGain) : null, "×")}</Metric>
      </dl>
      <div className="ss-signal">
        <span>{signal.snrDb === null ? "SNR unavailable" : `${measure(signal.snrDb, " dB")} SNR`}</span>
        <span>{signal.levelDbfs === null ? "Level unavailable" : measure(signal.levelDbfs, " dBFS")}</span>
        <span>{signal.clipRate === null ? "Clipping unavailable" : `${measure(signal.clipRate * 100, "%")} clipped`}</span>
      </div>
      <div className="ss-session-flags">
        {session.module === "fm" && <Chip tone={signal.rds === "decoded" ? "good" : "neutral"}>RDS {signal.rds ?? "unavailable"}</Chip>}
        {session.scanning && <Chip>Scanning</Chip>}
        {tuned && session.recording && <Chip tone="warning">Recording</Chip>}
      </div>
    </div>
  );
}

const hardwareLabels: Record<Status["hardware"]["state"], string> = {
  connected: "Connected", disconnected: "Disconnected", "cli-missing": "CLI missing",
  "binary-missing": "RX binary missing", "ffmpeg-missing": "FFmpeg missing", error: "Hardware error",
};

function Receiver({ sample }: { sample: Status | null }) {
  const hardware = sample?.hardware;
  const usb = hardware?.usbLink;
  return (
    <section className="ss-panel ss-receiver" aria-labelledby="ss-receiver-heading">
      <div className="ss-panel-heading">
        <h2 id="ss-receiver-heading">Receiver</h2>
        {sample && <span className="ss-tag" title="Open receiver event-stream subscriptions, not unique devices or people">{sample.clients} SSE {sample.clients === 1 ? "subscription" : "subscriptions"}</span>}
      </div>
      <div className="ss-receiver-device">
        <span>{hardware?.product || "SDR hardware"}</span>
        <Chip tone={hardware?.state === "connected" ? "good" : hardware ? "warning" : "neutral"}>{hardware ? hardwareLabels[hardware.state] : unavailable}</Chip>
        {sample?.simulator && <Chip>Simulator</Chip>}
        {sample?.replay && <Chip>Replay</Chip>}
      </div>
      {sample ? sample.sessions.length > 0 ? sample.sessions.map((session, index) => (
        <ReceiverSession key={`${session.module}-${session.startedAt}-${index}`} session={session} sampledAt={sample.sampledAt} />
      )) : <p className="ss-empty">No receiver sessions</p> : <p className="ss-empty">Receiver status unavailable</p>}
      <div className="ss-decoder-row">
        {([ ["AIS", sample?.ais], ["ADS-B", sample?.adsb] ] as const).map(([label, state]) => (
          <div key={label}><span>{label}</span><Chip tone={state === "running" ? "good" : state === "error" ? "error" : "neutral"}>{state ? pretty(state) : unavailable}</Chip></div>
        ))}
      </div>
      <div className="ss-usb-summary">
        <div>
          <strong>USB{usb ? ` · ${usbLinkStateLabel(usb.state)}` : " · Unavailable"}{usb?.source === "simulator" ? " (simulator)" : ""}</strong>
          {usb && <span>{usb.speedMbps === null ? "Negotiated speed unavailable" : measure(finite(usb.speedMbps, 0), " Mb/s negotiated")}{usb.nominalBytesPerSecond === null ? "" : ` · ${measure(finite(usb.nominalBytesPerSecond / 1e6, 0), " MB/s nominal RX")}`}</span>}
        </div>
        <a href="#usb-link" className="ss-inline">USB details <Icon name="arrow" /></a>
      </div>
    </section>
  );
}

function Alerts({ sample, storageWarning }: { sample: Status | null; storageWarning: string | null }) {
  const alerts: Status["alerts"] = [...(sample?.alerts ?? [])];
  if (storageWarning) alerts.push({ module: "storage", severity: "warning", title: storageWarning,
    atMs: sample?.sampledAt ?? 0, advice: null });
  const tone = alerts.some((event) => event.severity === "error") ? "error" : alerts.some((event) => event.severity === "warning") ? "warning" : alerts.length ? "info" : sample ? "good" : "neutral";
  return (
    <section className="ss-alerts" data-tone={tone} aria-labelledby="ss-alert-heading">
      <div className="ss-alert-label"><Icon name={alerts.length ? "alert" : "pulse"} /><h2 id="ss-alert-heading">Current alerts</h2>{alerts.length > 0 && <span>{alerts.length}</span>}</div>
      {alerts.length > 0 ? <ul>{alerts.map((event, index) => (
        <li key={`${event.module}-${event.atMs}-${index}`} data-tone={event.severity}>
          <Chip tone={event.severity}>{STATUS_MODULES[event.module]} · {STATUS_SEVERITIES[event.severity]}</Chip>
          <div><strong>{event.title}</strong>{event.advice && <p>{event.advice}</p>}
            {event.module === "storage" && <p><a className="ss-inline" href="#capture-storage">Check storage</a></p>}
          </div>
        </li>
      ))}</ul> : <p>{sample ? "No current alerts." : "Alert readings unavailable."}</p>}
    </section>
  );
}

const EVENT_PAGE_SIZE = 8;

function Timeline({ sample }: { sample: Status | null }) {
  const [severity, setSeverity] = useState("all");
  const [module, setModule] = useState("all");
  const [limit, setLimit] = useState(EVENT_PAGE_SIZE);
  const events = sample?.historyAvailable ? sample.events.filter((event) =>
    (severity === "all" || severity === event.severity) && (module === "all" || module === event.module)) : [];
  return (
    <section className="ss-panel ss-timeline" aria-labelledby="ss-timeline-heading">
      <div className="ss-panel-heading">
        <h2 id="ss-timeline-heading">Event timeline</h2>
        <div className="ss-filters">
          <label>Severity<select value={severity} onChange={(event) => { setSeverity(event.target.value); setLimit(EVENT_PAGE_SIZE); }}>
            <option value="all">All severities</option>{Object.entries(STATUS_SEVERITIES).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
          </select></label>
          <label>Module<select value={module} onChange={(event) => { setModule(event.target.value); setLimit(EVENT_PAGE_SIZE); }}>
            <option value="all">All modules</option>{Object.entries(STATUS_MODULES).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
          </select></label>
        </div>
      </div>
      {events.length ? (
        <ol className="ss-events">
          {events.slice(0, limit).map((event, index) => (
            <li key={`${event.module}-${event.atMs}-${index}`} data-tone={event.severity}>
              <Time at={event.atMs} />
              <div><div className="ss-event-title"><strong>{event.title}</strong><Chip tone={event.severity}>{STATUS_SEVERITIES[event.severity]}</Chip></div>
                {event.advice && <p>{event.advice}</p>}
              </div>
              <span className="ss-event-module">{STATUS_MODULES[event.module]}</span>
            </li>
          ))}
        </ol>
      ) : <p className="ss-empty">{!sample?.historyAvailable ? "Event history unavailable" : sample.events.length ? "No events match these filters." : "No recent events."}</p>}
      {events.length > EVENT_PAGE_SIZE && (
        <div className="ss-timeline-footer">
          <span>{Math.min(limit, events.length)} of {events.length} events</span>
          {events.length > limit && <button className="ss-button" type="button" onClick={() => setLimit(limit + EVENT_PAGE_SIZE)}>Show older events</button>}
        </div>
      )}
    </section>
  );
}

function download(sample: Status) {
  const report = new Blob([`${JSON.stringify(buildSafeStatusReport(sample), null, 2)}\n`], { type: "application/json" });
  const url = URL.createObjectURL(report);
  const link = document.createElement("a");
  link.href = url;
  link.download = "hackrf-system-status.json";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function SystemStatus({ storageWarning }: { storageWarning: string | null }) {
  const { sample, failed, paused, pending, history, refresh } = useLiveStatus();
  const freshness = paused ? "Updates paused" : failed ? "Live status unavailable" : sample ? "Live" : "Loading status";
  return (
    <div className="ss-console">
      <div className="ss-live-bar">
        <div className="ss-live-meta">
          <span className="ss-freshness" data-tone={failed ? "error" : sample && !paused ? "good" : "neutral"} role="status">{freshness}</span>
          {sample && <span className="ss-sampled">Sampled <Time at={sample.sampledAt} /></span>}
          {failed && <span className="ss-sampled">Retrying automatically</span>}
        </div>
        <button type="button" className="ss-button" title="Refresh live status" aria-busy={pending} onClick={() => void refresh(true)}><Icon name="refresh" /> Refresh status</button>
      </div>
      <Alerts sample={sample} storageWarning={storageWarning} />
      <div className="ss-overview"><Receiver sample={sample} /><Host sample={sample} history={history} /></div>
      <Timeline sample={sample} />
      <div className="ss-report">
        <div><strong>Diagnostic report</strong><p>Live status only. Excludes frequencies, identifiers, paths and diagnostic text.</p></div>
        <button type="button" className="ss-button" disabled={!sample} onClick={() => { if (sample) download(sample); }}><Icon name="download" /> Download safe JSON</button>
      </div>
    </div>
  );
}
