"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { CLS_BTN_GHOST, CLS_BTN_PRIMARY } from "@/components/module-ui";
import { activityCaptureHref, isSavedCaptureWindow, parseActivityTimestamp, type ActivitySummary, type ReceiverIssueKind } from "@/lib/activity-summary";
import { apiFetch } from "@/lib/api-client";
import { usbLinkLabel, usbSourceLabel } from "@/lib/usb-link";
import { APP_MODULES } from "@/lib/modules";

const STORAGE_KEY = "hackrf-webui.activity-seen.v1";
const REFRESH_MS = 60_000;
const number = new Intl.NumberFormat("en");
const timestamp = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" });
const issueLabels: Record<ReceiverIssueKind, string> = {
  error: "Receiver error", disconnection: "Device not found", "stream-loss": "Stream lost",
};

function utc(at: number): string {
  return `${timestamp.format(at)} UTC`;
}

function moduleName(id: string): string {
  return id === "receiver" ? "HackRF" : APP_MODULES.find((module) => module.id === id)?.label ?? id;
}

function duration(ms: number): string {
  if (ms > 0 && ms < 1_000) return "< 1 s";
  const seconds = Math.floor(ms / 1_000);
  const hours = Math.floor(seconds / 3_600);
  return [hours ? `${hours} h` : "", seconds >= 60 ? `${Math.floor(seconds / 60) % 60} m` : "", `${seconds % 60} s`].filter(Boolean).join(" ");
}

function readSeen(): number | undefined {
  try { return parseActivityTimestamp(localStorage.getItem(STORAGE_KEY)); } catch { return undefined; }
}

function formatStorage(bytes: number) {
  const units = ["B", "kB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${value.toLocaleString("en", { maximumFractionDigits: 2 })} ${units[unit]}`;
}

function Metric({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2">
      <dt className="font-mono text-xs text-[var(--muted-strong)]">{label}</dt>
      <dd title={title} className="mt-1 break-words font-mono text-lg tabular-nums text-[var(--foreground)]">{value}</dd>
    </div>
  );
}

function ActivityDigest({ summary, onNavigate }: { summary: ActivitySummary; onNavigate: () => void }) {
  const { captures, receiver, window, windowSource, activityByHour, activityByModule } = summary;
  const title = windowSource === "first-run" ? "Last 24 hours · first check" : windowSource === "limited"
    ? "Last 30 days · older activity not included" : "Since last marked seen";
  const maxHour = Math.max(1, ...activityByHour.map((entry) => entry.count));
  const hours = new Map(activityByHour.map(({ hour, count }) => [hour, count]));
  return (
    <div className="space-y-4">
      <div>
        <p className="text-sm font-semibold text-cyan-100">{title}</p>
        <p className="mt-1 text-xs text-[var(--muted-strong)]">{utc(window.fromMs)} → {utc(window.toMs)}</p>
      </div>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Metric label="New captures" value={number.format(captures.total)} />
        <Metric label="Pending review" value={number.format(captures.pending)} />
        <Metric label="Unique frequencies" value={number.format(captures.uniqueFrequencies)} />
        <Metric label="Capture size" value={formatStorage(captures.bytes)} title={`${number.format(captures.bytes)} bytes`} />
      </dl>
      {captures.unknownFileSizes > 0 && <p className="text-xs text-[var(--muted-strong)]">Size unknown for {number.format(captures.unknownFileSizes)} file(s).</p>}
      <div className="flex flex-wrap gap-2">
        <Link className={CLS_BTN_GHOST} href={activityCaptureHref(window)} onClick={onNavigate} prefetch={false}>View captures in SIGINT</Link>
        <Link className={CLS_BTN_GHOST} href={activityCaptureHref(window, true)} onClick={onNavigate} prefetch={false}>View pending in SIGINT</Link>
      </div>
      <section className="rounded-lg border border-white/10 p-3" aria-label="Signal activity">
        <h3 className="mb-2 font-semibold">Signal activity</h3>
        {activityByModule.length === 0 ? <p className="text-sm text-[var(--muted-strong)]">No activity events in this window.</p> : (
          <>
            <ul className="mb-3 flex flex-wrap gap-2 text-sm" aria-label="Events by module">
              {activityByModule.map(({ module, count }) => <li className="rounded border border-white/10 px-2 py-1" key={module}>{moduleName(module)} · {number.format(count)}</li>)}
            </ul>
            <p className="text-xs text-[var(--muted-strong)]">Events by hour of day (UTC)</p>
            <ol className="mt-1 grid h-16 grid-cols-[repeat(24,minmax(0,1fr))] items-end gap-0.5 sm:gap-1" aria-label="Events by UTC hour" role="list">
              {Array.from({ length: 24 }, (_, hour) => {
                const count = hours.get(hour) ?? 0;
                const label = `${String(hour).padStart(2, "0")}:00 UTC: ${number.format(count)} events`;
                return <li className="min-h-0.5 rounded-t bg-cyan-300/55" key={hour} style={{ height: `${count / maxHour * 100}%` }} title={label}><span className="sr-only">{label}</span></li>;
              })}
            </ol>
            <div className="mt-1 flex justify-between font-mono text-xs text-[var(--muted-strong)]" aria-hidden="true"><span>00</span><span>06</span><span>12</span><span>18</span><span>23</span></div>
          </>
        )}
      </section>
      <section className="rounded-lg border border-white/10 p-3" aria-label="Receiver history">
        <h3 className="font-semibold">Receiver history</h3>
        {receiver.sinceMs === null ? (
          <p className="mt-1 text-sm text-[var(--muted-strong)]">No receiver history recorded yet. Earlier operation is not backfilled.</p>
        ) : (
          <>
            {receiver.sinceMs > window.fromMs && (
              <p className="mt-1 text-sm text-amber-200">Partial history: observations started {utc(receiver.sinceMs)}.</p>
            )}
            <p className="mt-1 text-xs text-[var(--muted-strong)]">Managed sessions and observed device status. Uptime can lag by 30 seconds.</p>
            <dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Metric label="Observed uptime" value={duration(receiver.uptimeMs)} />
              <Metric label="Errors" value={number.format(receiver.errors)} />
              <Metric label="Disconnect reports" value={number.format(receiver.disconnections)} />
              <Metric label="Stream losses" value={number.format(receiver.streamLosses)} />
            </dl>
            {receiver.byModule.length > 0 && <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-sm" aria-label="Uptime by module">
              {receiver.byModule.map(({ module, uptimeMs }) => <li key={module}>{moduleName(module)} · {duration(uptimeMs)}</li>)}
            </ul>}
            {receiver.usbLinkTransitions?.length ? (
              <>
                <h4 className="mt-3 text-sm font-semibold">USB link transitions</h4>
                <ul className="mt-1 space-y-1 text-xs text-[var(--muted-strong)]" aria-label="USB link transitions">
                  {receiver.usbLinkTransitions.map((link, index) => <li key={`${link.atMs}-${index}`}>
                    {utc(link.atMs)} · {usbSourceLabel(link.source)} · {usbLinkLabel(link)}
                  </li>)}
                </ul>
              </>
            ) : null}
            {receiver.recentIssues.length > 0 && <ul className="mt-2 space-y-1 text-xs text-amber-100" aria-label="Recent receiver issues">
              {receiver.recentIssues.map(({ module, kind, atMs }, index) => <li key={`${module}-${kind}-${atMs}-${index}`}>{utc(atMs)} · {moduleName(module)} · {issueLabels[kind]}</li>)}
            </ul>}
          </>
        )}
      </section>
    </div>
  );
}

export function ActivitySummaryControl() {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const refresh = useRef<(() => void) | null>(null);
  const [open, setOpen] = useState(false);
  const [summary, setSummary] = useState<ActivitySummary | null>(null);
  const [error, setError] = useState("");
  const [saveError, setSaveError] = useState("");

  function openDialog() {
    if (!dialog.current || dialog.current.open) return;
    setSummary(null);
    setError("");
    setSaveError("");
    dialog.current.showModal();
    setOpen(true);
  }

  function closeDialog() {
    request.current?.abort();
    dialog.current?.close();
    setOpen(false);
  }

  function markSeen() {
    if (!summary || error || !dialog.current?.open) return;
    try {
      const current = readSeen();
      if (current === undefined || current < summary.window.toMs) localStorage.setItem(STORAGE_KEY, String(summary.window.toMs));
    } catch {
      setSaveError("This browser did not save your acknowledgement.");
      return;
    }
    closeDialog();
  }

  useEffect(() => {
    if (!open) return;
    let controller: AbortController | null = null;
    let loading = false;
    const load = async () => {
      if (loading || !dialog.current?.open || document.visibilityState === "hidden") return;
      loading = true;
      controller = new AbortController();
      request.current = controller;
      const { signal } = controller;
      try {
        const since = readSeen();
        const response = await apiFetch(`/api/activity-summary${since === undefined ? "" : `?since=${since}`}`, { cache: "no-store", signal });
        if (!response.ok) throw new Error("Activity summary request failed.");
        const payload = await response.json() as ActivitySummary;
        if (!isSavedCaptureWindow(payload.window)) throw new Error("Invalid summary window.");
        if (!signal.aborted) { setSummary(payload); setError(""); }
      } catch {
        if (!signal.aborted) setError("Could not load activity. Try refreshing.");
      } finally { loading = false; }
    };
    const tick = () => { void load(); };
    refresh.current = tick;
    tick();
    const timer = window.setInterval(tick, REFRESH_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
      controller?.abort();
      refresh.current = null;
    };
  }, [open]);

  return (
    <>
      <button aria-haspopup="dialog" aria-label="While you were away" title="While you were away" type="button" onClick={openDialog}
        className="inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-white/10 text-[var(--muted-strong)] transition hover:border-cyan-300/40 hover:text-cyan-100 focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
        <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 11a9 9 0 1 1 2.6 6.4M3 5v6h6m3-4v5l3 2" />
        </svg>
      </button>
      <dialog ref={dialog} onClose={() => {
        if (!dialog.current?.open) {
          request.current?.abort();
          setOpen(false);
        }
      }} aria-labelledby="activity-summary-title"
        className="m-auto max-h-[calc(100dvh-1.5rem)] w-[min(42rem,calc(100vw-1.5rem))] overflow-auto rounded-xl border border-cyan-300/25 bg-[#08121e] text-[var(--foreground)] shadow-2xl backdrop:bg-black/70">
        <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3 sm:px-5">
          <h2 className="text-lg font-semibold" id="activity-summary-title">While you were away</h2>
          <button aria-label="Close activity summary" autoFocus className={`${CLS_BTN_GHOST} size-10 px-0 py-0`} type="button" onClick={closeDialog}>×</button>
        </div>
        <div className="space-y-3 px-4 py-3 sm:px-5">
          {error && <p className="rounded border border-rose-300/25 px-3 py-2 text-sm text-rose-100" role="alert">{error}</p>}
          {!summary && !error && <p role="status" className="text-sm text-[var(--muted-strong)]">Loading activity…</p>}
          {summary && <ActivityDigest summary={summary} onNavigate={closeDialog} />}
          {saveError && <p role="alert" className="text-sm text-rose-100">{saveError}</p>}
        </div>
        <div className="sticky bottom-0 flex flex-wrap justify-end gap-2 border-t border-white/10 bg-[#08121e] px-4 py-3 sm:px-5">
          <button className={CLS_BTN_GHOST} type="button" onClick={() => refresh.current?.()}>Refresh</button>
          <button className={CLS_BTN_PRIMARY} type="button" onClick={markSeen} disabled={!summary || !!error}>Mark seen</button>
        </div>
      </dialog>
    </>
  );
}
