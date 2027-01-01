"use client";

import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { apiFetch } from "@/lib/api-client";
import type { HardwareStatus } from "@/lib/types";
import { usbLinkLabel, usbSourceLabel } from "@/lib/usb-link";

const UsbStatusContext = createContext<{ status: HardwareStatus | null; error: string; refresh: () => Promise<void> }>({
  status: null, error: "", refresh: async () => {},
});

export function UsbStatusProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<HardwareStatus | null>(null);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    if (document.visibilityState === "hidden") return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const response = await apiFetch("/api/hardware", { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]) });
      if (!response.ok) throw new Error("USB status unavailable");
      const data = await response.json() as HardwareStatus;
      if (!controller.signal.aborted) { setStatus(data); setError(""); }
    } catch {
      if (!controller.signal.aborted) { setStatus(null); setError("Could not read HackRF status."); }
    }
  }, []);
  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 5_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      request.current?.abort();
    };
  }, [refresh]);
  return <UsbStatusContext.Provider value={{ status, refresh, error }}>{children}</UsbStatusContext.Provider>;
}

export function useUsbStatus() { return useContext(UsbStatusContext); }

const number = new Intl.NumberFormat("en", { maximumFractionDigits: 3 });

export function UsbLinkFields({ status, className = "", showRevision = false }: {
  status: HardwareStatus | null;
  className?: string;
  showRevision?: boolean;
}) {
  const link = status?.usbLink;
  const disconnected = link?.state === "disconnected";
  const unavailable = "Unavailable";
  const fields = [
    ["Device", disconnected ? "Not detected" : status?.product || unavailable],
    ...(showRevision ? [["Hardware revision", !disconnected && status?.hardware || unavailable]] : []),
    ["Firmware", !disconnected && status?.firmware || unavailable],
    ["Negotiated speed", link?.speedMbps == null ? unavailable : `${number.format(link.speedMbps)} Mb/s`],
    ["Configured RX sample rate", link?.sampleRateHz == null ? unavailable : `${number.format(link.sampleRateHz / 1e6)} MS/s`],
    ["Nominal RX IQ payload", link?.nominalBytesPerSecond == null ? unavailable : `${number.format(link.nominalBytesPerSecond / 1e6)} MB/s`],
  ];
  return (
    <dl className={`grid grid-cols-2 gap-3 text-sm ${className}`}>
      {fields.map(([label, value]) => (
        <div key={label} className="min-w-0">
          <dt className="text-xs text-[var(--muted)]">{label}</dt>
          <dd className="break-words font-mono">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function UsbStatusIndicator() {
  const { status } = useUsbStatus();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialogId = useId();
  const [open, setOpen] = useState(false);
  const link = status?.usbLink;
  const label = link ? `${usbLinkLabel(link)}${link.source === "simulator" ? ` · ${usbSourceLabel(link.source)}` : ""}` : "Status unavailable";
  const compact = link?.speedMbps ?? (link?.state === "disconnected" ? "Off" : "?");
  const stateClass = link?.state === "high-speed" ? "border-emerald-300/25 bg-emerald-300/10 text-emerald-100"
    : link?.state === "degraded" ? "border-amber-300/25 bg-amber-300/10 text-amber-100"
      : link?.state === "disconnected" ? "border-rose-300/25 bg-rose-300/10 text-rose-100"
        : "border-white/10 bg-white/[0.03] text-[var(--muted-strong)]";
  return (
    <>
      <button ref={trigger} type="button" aria-label={`USB link: ${label}`} aria-haspopup="dialog"
        aria-controls={dialogId} aria-expanded={open} onClick={() => {
          // Touch does not always focus the opener; make it the restoration target.
          trigger.current?.focus({ preventScroll: true });
          dialog.current?.showModal();
          setOpen(true);
        }}
        className={`inline-flex min-h-10 min-w-10 shrink-0 items-center justify-center gap-0.5 rounded-full border px-1.5 font-mono text-xs font-semibold transition hover:brightness-125 focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${stateClass}`}>
        <svg aria-hidden="true" className="size-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 19V3m-2 2 2-2 2 2M12 14c-3 0-5-2-5-5m5 7c3 0 5-2 5-5" />
          <circle cx="12" cy="21" r="2" /><circle cx="7" cy="7" r="2" /><path d="M15 7h4v4h-4z" />
        </svg>
        <span aria-hidden="true">{compact}</span>
      </button>
      <dialog ref={dialog} id={dialogId} aria-labelledby={`${dialogId}-heading`} onClose={() => setOpen(false)}
        className="fixed inset-0 m-auto max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-sm overflow-y-auto rounded-2xl border border-white/15 bg-[#080f1c] p-4 text-[var(--foreground)] shadow-2xl backdrop:bg-black/75">
        <div className="flex items-center justify-between gap-2">
          <h2 id={`${dialogId}-heading`} className="text-lg font-semibold">USB link</h2>
          <button type="button" aria-label="Close USB link details" onClick={() => dialog.current?.close()}
            className="inline-flex size-10 shrink-0 items-center justify-center rounded-full border border-white/15 text-xl focus-visible:outline-2 focus-visible:outline-[var(--accent)]">×</button>
        </div>
        <p role="status" className={`mt-2 inline-block rounded-full border px-2.5 py-1 text-sm ${stateClass}`}>{label}</p>
        <UsbLinkFields status={status} className="mt-4" />
        <Link href="/runtime#usb-link" prefetch={false} onNavigate={() => dialog.current?.close()}
          className="mt-4 inline-flex min-h-10 items-center rounded-lg border border-white/15 px-3 text-sm font-semibold text-[var(--accent)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
          Open USB diagnostics in System Status
        </Link>
      </dialog>
    </>
  );
}
