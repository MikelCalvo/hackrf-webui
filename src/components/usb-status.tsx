"use client";

import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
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

export function UsbStatusIndicator() {
  const { status } = useUsbStatus();
  const link = status?.usbLink;
  const label = link ? `${usbLinkLabel(link)}${link.source === "simulator" ? ` (${usbSourceLabel(link.source)})` : ""}` : "Status unavailable";
  const stateClass = link?.state === "high-speed" ? "border-emerald-300/25 bg-emerald-300/10 text-emerald-100"
    : link?.state === "degraded" ? "border-amber-300/25 bg-amber-300/10 text-amber-100"
      : link?.state === "disconnected" ? "border-rose-300/25 bg-rose-300/10 text-rose-100"
        : "border-white/10 bg-white/[0.03] text-[var(--muted-strong)]";
  const details = [
    link?.state !== "disconnected" && status?.product,
    link?.state !== "disconnected" && status?.firmware && `Firmware ${status.firmware}`,
    link?.sampleRateHz != null && `${(link.sampleRateHz / 1e6).toLocaleString("en")} MS/s configured`,
    link?.nominalBytesPerSecond != null && `${(link.nominalBytesPerSecond / 1e6).toLocaleString("en")} MB/s nominal IQ`,
  ].filter(Boolean).join(" · ");
  return (
    <Link href="/runtime#usb-link" prefetch={false} aria-label={`USB link: ${label}`} title={`USB link: ${label}${details ? ` · ${details}` : ""}`}
      className={`inline-flex size-10 shrink-0 items-center justify-center rounded-full border transition hover:brightness-125 focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${stateClass}`}>
      <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 19V3m-2 2 2-2 2 2M12 14c-3 0-5-2-5-5m5 7c3 0 5-2 5-5" />
        <circle cx="12" cy="21" r="2" /><circle cx="7" cy="7" r="2" /><path d="M15 7h4v4h-4z" />
      </svg>
    </Link>
  );
}
