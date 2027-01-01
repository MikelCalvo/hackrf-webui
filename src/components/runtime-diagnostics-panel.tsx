"use client";

import Link from "next/link";
import { CommandPaletteTrigger } from "@/components/command-palette";
import { StoragePanel } from "@/components/capture-storage";
import { SystemStatus } from "@/components/system-status";
import { UsbDiagnostics } from "@/components/usb-diagnostics";
import { useUsbStatus } from "@/components/usb-status";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { apiFetch } from "@/lib/api-client";
import { APP_MODULES, getAppModulePath, readStoredAppModule } from "@/lib/modules";
import type { RuntimeDiagnostics } from "@/lib/runtime-diagnostics";
import { CLS_BTN_GHOST, Spinner, cx } from "@/components/module-ui";

const views = [...APP_MODULES, { path: "/settings", label: "Settings" }];

function moduleUrl(raw: string | undefined, fmOnly: boolean): URL | null {
  if (!raw) return null;
  try {
    const url = new URL(raw, window.location.origin);
    return url.origin === window.location.origin && views.some(({ path }) => path === url.pathname)
      && (!fmOnly || url.pathname === "/fm") ? url : null;
  } catch {
    return null;
  }
}

function previousModule(fmOnly: boolean): URL | null {
  const navigation = window.navigation;
  const index = navigation?.currentEntry?.index ?? -1;
  const entry = index > 0 ? navigation.entries()[index - 1] : undefined;
  // Only traverse known in-app history. A direct load can follow an unrelated visit.
  return entry?.sameDocument ? moduleUrl(entry.url ?? undefined, fmOnly) : null;
}

function observeNavigation(callback: () => void) {
  window.navigation?.addEventListener("currententrychange", callback);
  return () => window.navigation?.removeEventListener("currententrychange", callback);
}

export function ReturnToModuleLink({ fmOnly = false }: { fmOnly?: boolean }) {
  const href = useSyncExternalStore(observeNavigation, () => {
    const returnTo = new URLSearchParams(window.location.search).get("returnTo");
    const from = previousModule(fmOnly) ?? moduleUrl(returnTo ?? undefined, fmOnly) ?? moduleUrl(document.referrer, fmOnly);
    if (from) return `${from.pathname}${from.search}${from.hash}`;
    return getAppModulePath((fmOnly ? null : readStoredAppModule()) ?? "fm");
  }, () => "/fm");
  const label = views.find(({ path }) => href.split(/[?#]/, 1)[0] === path)?.label ?? "FM";

  return (
    <Link
      className={cx(CLS_BTN_GHOST, "min-h-11")}
      href={href}
      onNavigate={(event) => {
        if (previousModule(fmOnly)) {
          event.preventDefault();
          window.history.back();
        }
      }}
    >
      <span aria-hidden="true">←</span> Back to {label}
    </Link>
  );
}

type Probe = {
  path: string;
  exists: boolean;
  writable: boolean;
};

type LoadState =
  | { status: "idle" | "loading"; data: null; error: null }
  | { status: "ready"; data: RuntimeDiagnostics; error: null }
  | { status: "error"; data: null; error: string };

function BoolBadge({ active, label }: { active: boolean; label: string }) {
  return (
    <span
      className={cx(
        "rounded-full border px-3 py-1 text-xs font-semibold uppercase tracking-[0.18em]",
        active
          ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-200"
          : "border-white/10 bg-white/[0.03] text-[var(--muted)]",
      )}
    >
      {label}: {active ? "on" : "off"}
    </span>
  );
}

function StatusBadge({ value }: { value: string }) {
  const tone = value === "connected" || value === "running" || value === "ready"
    ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-200"
    : value === "error"
      ? "border-rose-400/30 bg-rose-400/10 text-rose-200"
      : "border-amber-300/30 bg-amber-300/10 text-amber-100";
  return <span className={cx("rounded-full border px-2 py-0.5 text-xs font-semibold uppercase", tone)}>{value}</span>;
}

function ProbeRow({ name, probe }: { name: string; probe: Probe }) {
  return (
    <div className="grid gap-2 rounded-2xl border border-white/10 bg-black/20 p-3 sm:grid-cols-[minmax(8rem,12rem)_minmax(0,1fr)_auto] sm:items-center">
      <div className="text-sm font-semibold text-white">{name}</div>
      <code className="break-all rounded-lg bg-black/30 px-2 py-1 text-xs text-[var(--muted)]">{probe.path}</code>
      <div className="flex gap-2 text-xs">
        <span className={probe.exists ? "text-emerald-200" : "text-rose-200"}>{probe.exists ? "exists" : "missing"}</span>
        <span className={probe.writable ? "text-emerald-200" : "text-amber-100"}>{probe.writable ? "writable" : "read-only"}</span>
      </div>
    </div>
  );
}

export function RuntimeDiagnosticsPanel() {
  const { refresh: refreshUsb } = useUsbStatus();
  const [state, setState] = useState<LoadState>({ status: "idle", data: null, error: null });
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);

  async function loadDiagnostics() {
    if (request.current) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    request.current = controller;
    setDetailsOpen(true);
    setState({ status: "loading", data: null, error: null });
    void refreshUsb();
    try {
      const response = await apiFetch("/api/runtime/diagnostics", { cache: "no-store", signal });
      if (!response.ok) {
        const body = await response.json().catch(() => ({ message: response.statusText }));
        throw new Error(typeof body.message === "string" ? body.message : `Diagnostics failed with ${response.status}`);
      }
      const data = await response.json() as RuntimeDiagnostics;
      if (!controller.signal.aborted) setState({ status: "ready", data, error: null });
    } catch (error) {
      if (!controller.signal.aborted) {
        setState({ status: "error", data: null, error: error instanceof Error ? error.message : "Diagnostics failed." });
      }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  useEffect(() => () => { request.current?.abort(); }, []);

  const pathEntries = state.status === "ready" ? Object.entries(state.data.paths) : [];

  return (
    <main className="ss-page">
      <div className="ss-frame">
        <header className="ss-page-header">
          <nav className="ss-page-nav" aria-label="Status navigation"><ReturnToModuleLink /><CommandPaletteTrigger /></nav>
          <h1>System Status</h1>
        </header>

        <SystemStatus storageWarning={storageWarning} />
        <UsbDiagnostics />
        <StoragePanel onWarning={setStorageWarning} />

        <section className="ss-panel ss-diagnostics" aria-labelledby="runtime-diagnostics-heading">
          <div className="ss-diagnostics-heading">
            <div>
              <h2 id="runtime-diagnostics-heading">Runtime diagnostics</h2>
              <p>On-demand technical snapshot. Separate from live status.</p>
            </div>
            <button type="button" className="ss-button" disabled={state.status === "loading"} onClick={() => void loadDiagnostics()}>
              Refresh diagnostics
            </button>
          </div>
          {state.status === "ready" && <p className="text-xs text-[var(--muted)]">Snapshot captured <time dateTime={state.data.generatedAt}>{new Date(state.data.generatedAt).toLocaleString("en-GB", { timeZoneName: "short" })}</time></p>}
          <details open={detailsOpen} onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
            <summary>Technical snapshot</summary>
            <div className="grid gap-3">
              {state.status === "idle" ? <p className="text-sm text-[var(--muted)]">No snapshot collected. Select Refresh diagnostics to run the checks.</p> : null}
              {state.status === "loading" ? (
                <section className="rounded-3xl border border-white/10 bg-white/[0.03] p-8 text-center text-[var(--muted)]">
                  <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full border border-white/10 bg-white/[0.03]"><Spinner /></div>
                  Loading runtime diagnostics...
                </section>
              ) : null}

              {state.status === "error" ? (
                <section className="rounded-3xl border border-rose-400/20 bg-rose-500/10 p-6 text-rose-100">
                  <h2 className="text-lg font-semibold">Diagnostics unavailable</h2>
                  <p className="mt-2 text-sm">{state.error}</p>
                </section>
              ) : null}

              {state.status === "ready" ? (
                <>
                  <section className="grid gap-4 md:grid-cols-3">
                    <div className="rounded-3xl border border-white/10 bg-white/[0.03] p-5">
                      <p className="text-xs uppercase tracking-[0.2em] text-[var(--muted)]">App</p>
                      <p className="mt-2 break-words text-2xl font-bold">{state.data.app.name}</p>
                      <p className="text-sm text-[var(--muted)]">v{state.data.app.version}</p>
                    </div>
                    <div className="rounded-3xl border border-white/10 bg-white/[0.03] p-5">
                      <p className="text-xs uppercase tracking-[0.2em] text-[var(--muted)]">System</p>
                      <p className="mt-2 text-2xl font-bold">{state.data.system.node}</p>
                      <p className="text-sm text-[var(--muted)]">{state.data.system.platform} / {state.data.system.arch} / {state.data.system.cpus} CPU</p>
                    </div>
                    <div className="rounded-3xl border border-white/10 bg-white/[0.03] p-5">
                      <p className="text-xs uppercase tracking-[0.2em] text-[var(--muted)]">Generated</p>
                      <p className="mt-2 text-lg font-semibold">{new Date(state.data.generatedAt).toLocaleString()}</p>
                      <p className="text-sm text-[var(--muted)]">no-store API response</p>
                    </div>
                  </section>

                  <section className="rounded-3xl border border-white/10 bg-white/[0.03] p-5">
                    <h2 className="text-lg font-semibold">Modes</h2>
                    <div className="mt-4 flex flex-wrap gap-2">
                      <BoolBadge active={state.data.modes.simulator} label="Simulator" />
                      <BoolBadge active={state.data.modes.replay} label="Replay" />
                      <BoolBadge active={state.data.modes.authTokenConfigured} label="API token" />
                      <BoolBadge active={state.data.modes.publicTokenConfigured} label="Browser token" />
                      <BoolBadge active={state.data.modes.allowedOriginsConfigured} label="Origins" />
                    </div>
                  </section>

                  {state.data.warnings.length > 0 ? (
                    <section className="rounded-3xl border border-amber-300/20 bg-amber-300/10 p-5 text-amber-50">
                      <h2 className="text-lg font-semibold">Warnings</h2>
                      <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
                        {state.data.warnings.map((warning) => <li key={warning}>{warning}</li>)}
                      </ul>
                    </section>
                  ) : (
                    <section className="rounded-3xl border border-emerald-400/20 bg-emerald-400/10 p-5 text-emerald-50">
                      <h2 className="text-lg font-semibold">No runtime warnings</h2>
                      <p className="mt-1 text-sm text-emerald-100/80">Diagnostics did not report missing or failing runtime dependencies.</p>
                    </section>
                  )}

                  <section className="grid gap-4 lg:grid-cols-3">
                    <div className="rounded-3xl border border-white/10 bg-white/[0.03] p-5">
                      <h2 className="text-lg font-semibold">Hardware</h2>
                      <div className="mt-3 flex items-center gap-2"><StatusBadge value={state.data.hardware.state} /><span className="text-sm text-[var(--muted)]">{state.data.hardware.product || "HackRF"}</span></div>
                      <p className="mt-3 text-sm text-[var(--muted)]">{state.data.hardware.message}</p>
                    </div>
                    <div className="rounded-3xl border border-white/10 bg-white/[0.03] p-5">
                      <h2 className="text-lg font-semibold">AIS</h2>
                      <div className="mt-3 flex items-center gap-2"><StatusBadge value={state.data.services.ais.state} /><span className="text-sm text-[var(--muted)]">{state.data.services.ais.message}</span></div>
                    </div>
                    <div className="rounded-3xl border border-white/10 bg-white/[0.03] p-5">
                      <h2 className="text-lg font-semibold">ADS-B</h2>
                      <div className="mt-3 flex items-center gap-2"><StatusBadge value={state.data.services.adsb.state} /><span className="text-sm text-[var(--muted)]">{state.data.services.adsb.message}</span></div>
                    </div>
                  </section>

                  <section className="rounded-3xl border border-white/10 bg-white/[0.03] p-5">
                    <h2 className="text-lg font-semibold">Runtime paths</h2>
                    <div className="mt-4 grid gap-3">
                      {pathEntries.map(([name, probe]) => <ProbeRow key={name} name={name} probe={probe} />)}
                    </div>
                  </section>
                </>
              ) : null}
            </div>
          </details>
        </section>
      </div>
    </main>
  );
}