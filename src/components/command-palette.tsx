"use client";

import { usePathname, useRouter } from "next/navigation";
import {
  createContext, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type ReactNode,
} from "react";
import { CLS_INPUT, cx } from "@/components/module-ui";
import { useReceiver } from "@/components/receiver";
import { UsbStatusIndicator } from "@/components/usb-status";
import {
  StationFavoriteButton, StationLibraryDialog, StationLibraryFeedback, StationLibraryTrigger, useLibraryData, useShowStationLibrary,
} from "@/components/station-library";
import { apiFetch } from "@/lib/api-client";
import {
  buildPaletteTuneRequest, capturePaletteHref, DEFAULT_PALETTE_CONTROLS, FM_PRESETS_STORAGE_KEY,
  getPaletteChannelEntries, matchPaletteEntries, PALETTE_NAVIGATION, PALETTE_QUERY_MAX,
  parsePaletteFmFrequency, spectrumModuleForPath, stationPaletteEntry,
  type PaletteAction, type PaletteEntry, type PaletteSearchResponse, type SpectrumModule,
} from "@/lib/command-palette";
import { readStoredAppLocation, resolveAppLocation } from "@/lib/location";
import { CHANNEL_PRESETS, savedPresetToChannel, type SavedChannelPreset } from "@/lib/narrowband";
import type { AudioControls } from "@/lib/radio";
import { libraryPaletteEntry, stationFromReceiver, stationFromTune, stationKey } from "@/lib/station-library";
import type { FmStation, ResolvedAppLocation } from "@/lib/types";

type PaletteScope = { country: string | null; controls: AudioControls; location: ResolvedAppLocation };
type PaletteContextValue = {
  ready: boolean;
  open: boolean;
  show: () => void;
  registerScope: (scope: PaletteScope) => () => void;
  spectrum: SpectrumModule | null;
  clearSpectrum: (module: string) => void;
};
const PaletteContext = createContext<PaletteContextValue | null>(null);
const CHANNELS = getPaletteChannelEntries();
const PALETTE_ID = "command-palette";
const SEARCH_RESULTS = "command-palette-options";
const DEBOUNCE_MS = 250;

export function useCommandPaletteScope(scope: PaletteScope) {
  const register = useContext(PaletteContext)?.registerScope;
  useEffect(() => register?.(scope), [register, scope]);
}

export function usePaletteSpectrumOpen(module: string, open: () => void) {
  const palette = useContext(PaletteContext);
  const requested = palette?.spectrum === module;
  const clear = palette?.clearSpectrum;
  const show = useEffectEvent(open);
  useEffect(() => {
    if (!requested) return;
    show();
    clear?.(module);
  }, [requested, clear, module]);
}

export function CommandPaletteTrigger() {
  const palette = useContext(PaletteContext);
  const receiver = useReceiver();
  const current = receiver.offline ? null : stationFromReceiver(receiver.session);
  return (
    <div className="receiver-actions flex shrink-0 items-center gap-1.5 sm:gap-2">
      <UsbStatusIndicator />
      <StationLibraryTrigger />
      {current && <StationFavoriteButton station={current} current />}
      <button
        aria-label="Open command palette" aria-haspopup="dialog" aria-expanded={palette?.open ?? false}
        aria-controls={PALETTE_ID} aria-keyshortcuts="Control+K Meta+K"
        title="Command palette (Ctrl / ⌘ + K)" type="button" disabled={!palette?.ready}
        className="inline-flex min-h-10 min-w-10 shrink-0 items-center justify-center gap-1.5 rounded-full border border-white/10 bg-white/[0.03] px-2.5 text-xs text-[var(--muted-strong)] transition hover:border-white/20 hover:text-white focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
        onClick={palette?.show}
      >
        <svg aria-hidden="true" className="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
          <circle cx="10.5" cy="10.5" r="5.75" /><path d="m15 15 4 4" />
        </svg>
        <kbd aria-hidden="true" className="hidden font-mono text-[10px] xl:inline">Ctrl / ⌘ K</kbd>
      </button>
    </div>
  );
}

function readFmPresets(): PaletteEntry[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(FM_PRESETS_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(saved)) return [];
    return (saved as FmStation[]).flatMap((station) => {
      if (!station || typeof station.id !== "string" || typeof station.name !== "string" ||
        typeof station.freqMhz !== "number" || !Number.isFinite(station.freqMhz) || station.freqMhz < 64 || station.freqMhz > 108) return [];
      return [stationPaletteEntry(station, typeof station.location?.label === "string" ? station.location.label : "", true)];
    });
  } catch {
    return [];
  }
}

function readChannelPresets(module: keyof typeof CHANNEL_PRESETS): PaletteEntry[] {
  const { key, min, max } = CHANNEL_PRESETS[module];
  let saved: unknown;
  try { saved = JSON.parse(localStorage.getItem(key) ?? "[]"); }
  catch { return []; }
  if (!Array.isArray(saved)) return [];
  return (saved as SavedChannelPreset[]).flatMap((preset, index): PaletteEntry[] => {
    if (!preset || typeof preset.id !== "string" || !preset.id.trim() || typeof preset.label !== "string"
      || !preset.label.trim() || !Number.isFinite(preset.freqMhz) || preset.freqMhz < min || preset.freqMhz > max
      || (preset.notes !== undefined && typeof preset.notes !== "string")) return [];
    const channel = savedPresetToChannel(preset, index);
    return [{
      id: `preset:${module}:${channel.id}`, label: channel.label, freqMhz: channel.freqMhz,
      detail: `${channel.freqMhz} MHz · ${module.toUpperCase()} preset`, keywords: channel.notes,
      action: { kind: "channel", module, channel },
    }];
  });
}

function remoteEntries(payload: PaletteSearchResponse): PaletteEntry[] {
  return [
    ...payload.stations.map((station) => stationPaletteEntry(station, [station.city, station.country].filter(Boolean).join(", "))),
    ...payload.captures.map(({ id, label, module, freqMhz }): PaletteEntry => ({
      id: `capture:${id}`, label, detail: `Capture · ${module.toUpperCase()}${freqMhz === null ? "" : ` · ${freqMhz} MHz`}`,
      action: { kind: "navigate", href: capturePaletteHref(id) },
    })),
  ];
}

export function CommandPaletteProvider({ children }: { children: ReactNode }) {
  const receiver = useReceiver();
  const { favorites, folders, recents } = useLibraryData();
  const showLibrary = useShowStationLibrary();
  const pathname = usePathname();
  const router = useRouter();
  const scopeRef = useRef<PaletteScope | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const favoriteRow = useRef<HTMLDivElement>(null);
  const focusBefore = useRef<HTMLElement | null>(null);
  const busy = useRef(false);
  const [ready, setReady] = useState(false);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [presets, setPresets] = useState<PaletteEntry[]>([]);
  const [country, setCountry] = useState("");
  const [remote, setRemote] = useState<{ query: string; entries: PaletteEntry[]; failed: boolean } | null>(null);
  const [selection, setSelection] = useState<string | null>(null);
  const [failure, setFailure] = useState("");
  const [spectrum, setSpectrum] = useState<SpectrumModule | null>(null);
  const registerScope = useCallback((scope: PaletteScope) => {
    scopeRef.current = scope;
    return () => { if (scopeRef.current === scope) scopeRef.current = null; };
  }, []);
  const clearSpectrum = useCallback((module: string) => setSpectrum((pending) => pending === module ? null : pending), []);

  const dismiss = useCallback(() => {
    dialogRef.current?.close();
    setOpen(false);
    focusBefore.current?.focus({ preventScroll: true });
    focusBefore.current = null;
  }, []);
  const show = useCallback(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open || busy.current || document.querySelector('dialog:modal, [role="alertdialog"][aria-modal="true"]')) return;
    focusBefore.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const stored = readStoredAppLocation();
    setCountry(scopeRef.current?.country ?? stored?.catalogScope.countryId ?? "");
    setPresets([...readFmPresets(), ...readChannelPresets("airband"), ...readChannelPresets("maritime")]);
    setQuery("");
    setRemote(null);
    setSelection(null);
    setFailure("");
    dialog.showModal();
    setOpen(true);
  }, [setFailure]);
  useEffect(() => {
    const onShortcut = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
        !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "k") return;
      if (!dialogRef.current?.open && (busy.current || document.querySelector('dialog:modal, [role="alertdialog"][aria-modal="true"]'))) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (dialogRef.current?.open) dismiss();
      else show();
    };
    window.addEventListener("keydown", onShortcut, true);
    setReady(true);
    return () => window.removeEventListener("keydown", onShortcut, true);
  }, [show, dismiss]);

  useLayoutEffect(() => { if (open) inputRef.current?.focus({ preventScroll: true }); }, [open]);

  const term = query.trim();
  useEffect(() => {
    if (!open || term.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: term, country });
        const response = await apiFetch(`/api/command-palette?${params}`, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error("Search failed");
        const payload: PaletteSearchResponse = await response.json();
        if (!controller.signal.aborted) setRemote({ query: term, entries: remoteEntries(payload), failed: false });
      } catch {
        if (!controller.signal.aborted) setRemote({ query: term, entries: [], failed: true });
      }
    }, DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, term, country]);

  const sessionId = receiver.session?.id;
  const audible = receiver.session && receiver.session.kind !== "ais" && receiver.session.kind !== "adsb";
  const entries = useMemo(() => {
    const spectrumModule = spectrumModuleForPath(pathname);
    const commands: PaletteEntry[] = [
      { id: "spectrum", label: "Open spectrum", detail: `${spectrumModule.toUpperCase()} · Spectrum dock`, action: { kind: "spectrum" } },
      { id: "library", label: "Open station library", detail: "Favorites and recent tunes", action: { kind: "library" } },
    ];
    if (sessionId) {
      commands.push({ id: "stop", label: "Stop receiver", detail: "End the current session", action: { kind: "stop" } });
      if (audible) commands.push({ id: "mute", label: receiver.muted ? "Unmute receiver" : "Mute receiver", detail: "Receiver audio", action: { kind: "mute", muted: !receiver.muted } });
    }
    commands.push(...PALETTE_NAVIGATION);
    const starred = favorites.map((station) => libraryPaletteEntry(station, "Favorite",
      `${station.notes} ${folders.find(({ id }) => id === station.folderId)?.name ?? ""}`));
    const favoriteKeys = new Set(favorites.map(stationKey));
    const recent = recents.filter((station) => !favoriteKeys.has(stationKey(station))).map((station) => libraryPaletteEntry(station, "Recent"));
    if (!term) return [...commands, ...starred.slice(0, 4), ...recent.slice(0, 4)];
    const local = matchPaletteEntries([...commands, ...starred, ...recent, ...presets, ...CHANNELS], term);
    const freqMhz = parsePaletteFmFrequency(term);
    if (freqMhz !== null) {
      const station = { id: `palette-fm-${Math.round(freqMhz * 1e6)}`, name: `FM ${freqMhz} MHz`, freqMhz };
      local.unshift({ id: "manual-fm", label: `Tune ${freqMhz} MHz`, detail: "FM · Manual frequency", action: { kind: "fm", station } });
    }
    const matches = [...local, ...(remote?.query === term ? remote.entries : [])];
    const keyOf = ({ action }: PaletteEntry) => action.kind === "fm" || action.kind === "channel" ? stationKey(stationFromTune(action)) : null;
    const seen = new Set<string>();
    // Keep saved stations and browser presets distinct; omit a recent alias when the same
    // channel is already in these results. Recent-only names still remain searchable.
    for (const entry of matches) {
      if (entry.id.startsWith("Recent:") || entry.id === "manual-fm") continue;
      const key = keyOf(entry);
      if (key) seen.add(key);
    }
    return matches.filter((entry) => {
      const key = keyOf(entry);
      return !entry.id.startsWith("Recent:") || !key || !seen.has(key);
    });
  }, [audible, favorites, folders, pathname, presets, receiver.muted, recents, remote, sessionId, term]);
  const selected = entries.find((entry) => entry.id === selection) ?? entries[0];
  const selectedStation = selected?.action.kind === "fm" || selected?.action.kind === "channel" ? stationFromTune(selected.action) : null;
  const selectedIndex = selected ? entries.indexOf(selected) : -1;
  const activeOption = selectedIndex < 0 ? undefined : `${SEARCH_RESULTS}-${selectedIndex}`;
  useEffect(() => {
    if (open && activeOption) document.getElementById(activeOption)?.scrollIntoView({ block: "nearest" });
  }, [open, activeOption]);

  async function execute(action: PaletteAction, fromLibrary?: { restore: HTMLElement | null }) {
    if (busy.current) return;
    const returnFocus = fromLibrary ? fromLibrary.restore : focusBefore.current;
    if (!fromLibrary) dismiss();
    if (action.kind === "library") return showLibrary?.();
    if (action.kind === "navigate") return router.push(action.href);
    if (action.kind === "spectrum") {
      const target = spectrumModuleForPath(pathname);
      setSpectrum(target);
      if (pathname !== `/${target}`) router.push(`/${target}`);
      return;
    }
    if (action.kind === "mute") return receiver.setMuted(action.muted);
    busy.current = true;
    try {
      if (action.kind === "stop") {
        if (sessionId) await receiver.stop(sessionId);
      } else {
        const scope = scopeRef.current;
        const session = receiver.session;
        const target = action.kind === "fm" ? "fm" : action.module;
        const controls = session?.module === target && "controls" in session ? session.controls : scope?.controls ?? DEFAULT_PALETTE_CONTROLS;
        const options = action.kind === "channel" && session?.kind === "narrowband" && session.module === action.module ? {
          scanMode: session.scanMode, squelch: session.squelch, dwellTime: session.dwellTime, holdTime: session.holdTime,
        } : undefined;
        const location = scope?.location ?? resolveAppLocation(readStoredAppLocation(), null);
        await receiver.start(buildPaletteTuneRequest(action, controls, location, options), { confirmReplacement: true });
      }
    } catch (error) {
      // ReceiverProvider reports start errors and a cancelled confirmation isn't a failure.
      if (action.kind === "stop") setFailure(error instanceof Error ? error.message : "Could not stop the receiver.");
    } finally {
      busy.current = false;
      // Closing the receiver's confirmation can leave focus on body after unmount.
      // Do not steal it if the operator moved to a different control meanwhile.
      requestAnimationFrame(() => {
        if (document.activeElement === document.body && !document.querySelector("dialog:modal")) {
          returnFocus?.focus({ preventScroll: true });
        }
      });
    }
  }

  function onDialogKey(event: KeyboardEvent<HTMLDialogElement>) {
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      dismiss();
    } else if (event.key === "Tab") {
      event.preventDefault();
      const star = favoriteRow.current?.querySelector("button:not(:disabled)");
      const stops = [inputRef.current, closeRef.current, star].filter((node): node is HTMLElement => node instanceof HTMLElement);
      const current = stops.indexOf(document.activeElement as HTMLElement);
      stops[(current + (event.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus();
    } else if (event.target === inputRef.current && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      if (entries.length) {
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setSelection(entries[(selectedIndex + delta + entries.length) % entries.length].id);
      }
    } else if (event.target === inputRef.current && event.key === "Enter") {
      event.preventDefault();
      if (selected && !event.repeat) void execute(selected.action);
    }
  }

  const searching = open && term.length >= 2 && remote?.query !== term;
  const context = useMemo(() => ({ ready, open, show, registerScope, spectrum, clearSpectrum }),
    [ready, open, show, registerScope, spectrum, clearSpectrum]);
  return (
    <PaletteContext.Provider value={context}>
      {children}
      <dialog
        ref={dialogRef} id={PALETTE_ID} aria-labelledby="command-palette-title" aria-modal="true"
        onCancel={(event) => { event.preventDefault(); dismiss(); }} onKeyDown={onDialogKey}
        className="fixed inset-0 m-auto max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-xl overflow-hidden rounded-2xl border border-white/15 bg-[#080f1c] text-[var(--foreground)] shadow-2xl backdrop:bg-black/75 backdrop:backdrop-blur-sm open:flex open:flex-col sm:max-h-[min(34rem,calc(100dvh-2rem))]"
      >
        {open && <>
          <h2 id="command-palette-title" className="px-4 pt-3 text-sm font-semibold">Command palette</h2>
          <div className="flex shrink-0 items-center gap-2 px-4 py-3">
            <input ref={inputRef} role="combobox" aria-label="Search commands" aria-autocomplete="list" aria-expanded="true"
              aria-controls={SEARCH_RESULTS} aria-activedescendant={activeOption} autoComplete="off" spellCheck={false}
              className={cx(CLS_INPUT, "min-h-11 min-w-0 flex-1 text-base")} maxLength={PALETTE_QUERY_MAX}
              placeholder="Command, MHz, station or capture…" value={query}
              onChange={(event) => { setQuery(event.target.value); setSelection(null); }} />
            <button type="button" ref={closeRef} aria-label="Close command palette"
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-white/10 text-lg text-[var(--muted-strong)] hover:text-white focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
              onClick={dismiss}>×</button>
          </div>
          <div role="listbox" aria-label="Matching commands" id={SEARCH_RESULTS} className="min-h-0 overflow-y-auto overscroll-contain border-t border-white/8 p-2">
            {entries.map((entry, index) => (
              <div key={entry.id} id={`${SEARCH_RESULTS}-${index}`} role="option" aria-selected={entry === selected}
                className={cx("min-h-11 cursor-pointer rounded-lg border px-3 py-1.5 text-sm hover:bg-white/[0.06]", entry === selected ? "border-[var(--accent)]/35 bg-[var(--accent)]/10" : "border-transparent")}
                onPointerMove={(event) => { if (event.pointerType === "mouse") setSelection(entry.id); }}
                onClick={() => void execute(entry.action)}>
                <span className="block break-words font-medium">{entry.label}</span>
                <span className="block break-words font-mono text-[11px] text-[var(--muted-strong)]">{entry.detail}</span>
              </div>
            ))}
          </div>
          {selectedStation && <div ref={favoriteRow} className="flex shrink-0 items-center gap-2 border-t border-white/8 px-3 py-1.5">
            <StationFavoriteButton station={selectedStation} />
            <span className="min-w-0 break-words text-xs text-[var(--muted-strong)]">Favorite · {selectedStation.label}</span>
          </div>}
          {searching || !entries.length || (remote?.query === term && remote.failed) ? (
            <p role="status" className="shrink-0 border-t border-white/8 px-4 py-2 text-xs text-[var(--muted-strong)]">
              {searching ? "Searching local stations and captures…" : remote?.query === term && remote.failed ? "Local catalog or capture search unavailable." : "No matching commands."}
            </p>
          ) : null}
        </>}
      </dialog>
      <StationLibraryDialog onTune={(action, restore) => { void execute(action, { restore }); }} />
      <StationLibraryFeedback />
      {failure ? <div role="alert" className="fixed bottom-4 right-4 z-50 flex max-w-[90vw] gap-3 rounded-lg bg-rose-950 p-3 text-sm text-rose-100">
        {failure}<button type="button" className="underline" onClick={() => setFailure("")}>Dismiss</button>
      </div> : null}
    </PaletteContext.Provider>
  );
}
