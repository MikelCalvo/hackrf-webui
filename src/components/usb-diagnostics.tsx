"use client";

import { useEffect, useRef, useState } from "react";
import { CLS_BTN_GHOST, CLS_BTN_PRIMARY } from "@/components/module-ui";
import { useUsbStatus } from "@/components/usb-status";
import { apiFetch } from "@/lib/api-client";
import type { UsbThroughputResult } from "@/lib/types";
import { usbLinkStateLabel } from "@/lib/usb-link";

const endpoint = "/api/hardware/usb-test";
const number = new Intl.NumberFormat("en", { maximumFractionDigits: 3 });

function newId() {
  // getRandomValues is also available on local HTTP origins without randomUUID.
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function testRequest(method: "POST" | "DELETE", id: string, signal?: AbortSignal) {
  return apiFetch(endpoint, {
    method, signal, keepalive: method === "DELETE", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }),
  });
}

export function UsbDiagnostics() {
  const { status: hardware, refresh } = useUsbStatus();
  const link = hardware?.usbLink;
  const owned = useRef<{ id: string; abort: AbortController } | null>(null);
  const [pending, setPending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [result, setResult] = useState<UsbThroughputResult | null>(null);

  useEffect(() => {
    const stop = () => {
      const test = owned.current;
      if (!test) return;
      owned.current = null;
      void testRequest("DELETE", test.id).catch(() => {});
      test.abort.abort();
      setPending(false);
      setCancelling(false);
    };
    window.addEventListener("pagehide", stop);
    return () => { window.removeEventListener("pagehide", stop); stop(); };
  }, []);

  async function run() {
    if (owned.current || link?.testAvailability !== "available") return;
    const test = { id: newId(), abort: new AbortController() };
    owned.current = test;
    setPending(true);
    setMessage(null);
    setResult(null);
    try {
      const response = await testRequest("POST", test.id, test.abort.signal);
      const data = await response.json();
      if (owned.current !== test) return;
      if (!response.ok) setMessage(typeof data.message === "string" ? data.message : "RX throughput test failed.");
      else setResult(data as UsbThroughputResult);
    } catch {
      if (owned.current === test) setMessage("Could not reach the RX throughput test.");
    } finally {
      if (owned.current === test) {
        owned.current = null;
        setPending(false);
        setCancelling(false);
        refresh();
      }
    }
  }

  async function cancel() {
    const test = owned.current;
    if (!test || cancelling) return;
    setCancelling(true);
    try {
      const response = await testRequest("DELETE", test.id);
      if (!response.ok && response.status !== 404) throw new Error("Cancellation rejected");
      if (response.status === 404 && owned.current === test) {
        // POST might still be in transit or have just closed. Also cancel the request.
        test.abort.abort();
      }
    } catch {
      if (owned.current === test) {
        setCancelling(false);
        setMessage("Could not cancel the test. It will time out automatically.");
      }
    }
  }

  const results = result?.measurement;
  const fields = [
    ["Device", link?.state === "disconnected" ? "Not detected" : hardware?.product || "Unavailable"],
    ["Hardware revision", link?.state === "disconnected" ? "Unavailable" : hardware?.hardware || "Unavailable"],
    ["Firmware", link?.state === "disconnected" ? "Unavailable" : hardware?.firmware || "Unavailable"],
    ["Negotiated speed", link?.speedMbps == null ? "Unavailable" : `${number.format(link.speedMbps)} Mb/s`],
    ["Configured RX sample rate", link?.sampleRateHz == null ? "Unavailable" : `${number.format(link.sampleRateHz / 1e6)} MS/s`],
    ["Nominal RX IQ payload", link?.nominalBytesPerSecond == null ? "Unavailable" : `${number.format(link.nominalBytesPerSecond / 1e6)} MB/s`],
  ];
  return (
    <section id="usb-link" className="scroll-mt-4 rounded-3xl border border-white/10 bg-white/[0.03] p-5" aria-labelledby="usb-link-heading">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id="usb-link-heading" className="text-lg font-semibold">USB link</h2>
        <span className={link?.state === "degraded" ? "text-sm text-amber-100" : "text-sm text-[var(--muted)]"}>
          {link ? usbLinkStateLabel(link.state) : "Status unavailable"}{link?.source === "simulator" ? " · Simulator" : ""}
        </span>
      </div>
      <dl className="my-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 xl:grid-cols-6">
        {fields.map(([label, value]) => <div key={label} className="min-w-0"><dt className="text-xs text-[var(--muted)]">{label}</dt><dd className="break-words font-mono">{value}</dd></div>)}
      </dl>
      <p className="text-sm text-[var(--muted)]">Negotiated USB speed is not measured throughput or a guarantee of stable reception.</p>
      {link?.state === "degraded" ? <p className="mt-1 text-sm text-amber-100">This HackRF One negotiated below USB High-Speed. Check the cable, port and any hub.</p> : null}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" className={CLS_BTN_PRIMARY} onClick={() => void run()} disabled={pending || link?.testAvailability !== "available"}>
          Run RX throughput test
        </button>
        {pending ? <button type="button" className={CLS_BTN_GHOST} onClick={() => void cancel()} disabled={cancelling}>
          Cancel RX throughput test
        </button> : null}
      </div>
      <p className="mt-2 text-sm text-[var(--muted)]">
        {link?.testAvailability === "busy" ? "Stop the active receiver session before testing." :
          link?.testAvailability === "running" && !pending ? "An RX throughput test is already running." :
            link?.testAvailability === "unavailable" ? "The test requires one HackRF One with a known USB link and hackrf_transfer." :
              "Two seconds of RX at 8 MS/s. Samples are discarded; this never transmits."}
      </p>
      <div role="status" className="mt-2 text-sm">
        {message ?? (pending ? (cancelling ? "Cancelling RX throughput test…" : "Running RX throughput test…") :
          result?.source === "simulator" ? "Simulation complete. No physical throughput was measured." :
            results ? `Last measured RX throughput: ${number.format(results.megabytesPerSecond)} MB/s at ${number.format(results.sampleRateHz / 1e6)} MS/s (${number.format(results.bytes / 1e6)} MB over ${number.format(results.elapsedMs / 1e3)} s, including setup and shutdown).` : null)}
      </div>
    </section>
  );
}
