"use client";

import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { attachFmStream } from "@/lib/fm-live";
import { FmReplay, useFmReplay } from "@/components/fm-replay";
import { RadioIcon } from "@/components/radio-icon";
import { CapturePlayback, useCaptureDucking, useReceiverAudioFocus, type ReceiverOutputGate } from "@/components/receiver-audio-focus";
import { useReceiverSink } from "@/components/receiver-audio-sink";
import { useReceiverMediaSession } from "@/components/receiver-media-session";
import { LISTENING_PREFS_KEY, listeningOutput, listeningPreference, parseListeningPreferences, type ListeningPreference, type ListeningPreferences } from "@/lib/receiver-audio";
import "./receiver-audio.css";
import { appendApiToken } from "@/lib/api-client";
import { formatRadioSessionAudioUrl } from "@/lib/narrowband";
import { useCurrentFmRds } from "./fm-rds";
import { APP_MODULES, getAppModulePath } from "@/lib/modules";
import type { CreateRadioSessionRequest, RadioSessionEvent, RadioSessionModule, RadioSessionSnapshot } from "@/lib/radio-session";
import { createRadioSession, listRadioSessions, stopRadioSession, updateRadioSession } from "@/lib/radio-session-client";

export type SessionListener = (event: RadioSessionEvent) => void;
type Receiver = {
  session: RadioSessionSnapshot | null;
  offline: boolean;
  muted: boolean;
  setMuted: (muted: boolean) => void;
  refresh: () => Promise<void>;
  start: (request: CreateRadioSessionRequest, options?: { confirmReplacement?: boolean }) => Promise<RadioSessionSnapshot>;
  stop: (id: string) => Promise<void>;
  subscribe: (listener: SessionListener, onDisconnect?: (id: string) => void) => () => void;
};
const ReceiverContext = createContext<Receiver | null>(null);

export function useReceiver(): Receiver {
  const receiver = useContext(ReceiverContext);
  if (!receiver) throw new Error("Missing receiver provider");
  return receiver;
}

function moduleName(id: RadioSessionModule): string {
  return APP_MODULES.find((item) => item.id === id)!.label.toUpperCase();
}

function tuning(session: RadioSessionSnapshot) {
  if (session.kind === "ais" || session.kind === "adsb") {
    const label = session.kind === "ais" ? `${session.vesselCount} vessels` : `${session.aircraftCount} aircraft`;
    return { label, freq: session.runtime.centerFreqHz / 1e6 };
  }
  if (session.kind === "fm") {
    const station = session.pendingStation ?? session.activeStation;
    return { label: station?.name, freq: station?.freqMhz };
  }
  const channel = session.pendingChannel ?? session.activeChannel;
  return { label: channel?.label, freq: channel?.freqMhz };
}

type SwitchRequest = { from: RadioSessionModule; to: RadioSessionModule; resolve: (accepted: boolean) => void };

function SwitchDialog({ request, finish }: { request: SwitchRequest; finish: (ok: boolean) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const sameModule = request.from === request.to;
  const target = moduleName(request.to);
  return (
    <dialog ref={ref} aria-labelledby="switch-title" onCancel={() => finish(false)}
      className="m-auto w-[min(26rem,92vw)] rounded-xl border border-white/15 bg-slate-950 p-5 text-slate-100 backdrop:bg-black/70">
      <h2 id="switch-title" className="text-lg font-semibold">Switch receiver?</h2>
      <p className="mt-2 text-sm leading-6 text-slate-300">
        {sameModule
          ? `Tuning a new ${target} channel will stop the current session on the HackRF.`
          : `Starting ${target} will stop the current ${moduleName(request.from)} session on the HackRF.`}
      </p>
      <div className="mt-5 flex flex-wrap justify-end gap-3">
        <button type="button" className="rounded border border-white/20 px-4 py-2" onClick={() => finish(false)}>Cancel</button>
        <button type="button" className="rounded border border-cyan-300/40 bg-cyan-400/10 px-4 py-2 text-cyan-100" onClick={() => finish(true)}>
          {sameModule ? `Retune ${target}` : `Switch to ${target}`}
        </button>
      </div>
    </dialog>
  );
}

/** A single player stays mounted across navigation. Never start a second RF stream to resume audio. */
function ReceiverBar({ session, listen, ownsOutput, claimOutput, outputGate, ducked, preference, changePreference }: {
  session: RadioSessionSnapshot; listen: boolean; ownsOutput: boolean; claimOutput: () => void; ducked: boolean;
  outputGate: ReceiverOutputGate;
  preference: ListeningPreference; changePreference: (patch: Partial<ListeningPreference>) => void;
}) {
  const { stop, offline, setMuted } = useReceiver();
  const { volume, muted, eq } = preference;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const [mediaPaused, setMediaPaused] = useState(false);
  const [resume, setResume] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [stopping, setStopping] = useState(false);
  const [failure, setFailure] = useState("");
  const { label, freq } = tuning(session);
  const fm = session.kind === "fm" ? session : null;
  const live = useCurrentFmRds(fm);
  const liveText = live?.radioText || [live?.artist, live?.title].filter(Boolean).join(" · ");
  const scanning = "mode" in session && session.mode === "scan";
  const recording = "recording" in session && session.recording;
  const audible = session.audioAvailable && (!scanning || session.state === "locked" || session.state === "active");
  const source = audible ? formatRadioSessionAudioUrl(session.id) : null;
  const [joined, setJoined] = useState<string | null>(null);
  const enabled = listen || joined === session.id;
  // A new element flushes browser-decoded audio on retune; the RF session stays put.
  const isFm = session.kind === "fm";
  const station = isFm && enabled && source && session.activeStation && !session.pendingStation
    ? `${session.id}:${session.streamId}:${session.activeStation.freqMhz}:${attempt}` : null;
  const playerKey = station ?? `native:${session.id}:${attempt}`;
  const output = listeningOutput(volume, muted || mediaPaused, ducked, ownsOutput);
  // Feed user preferences to the player independently of React's focus state.
  // The synchronous output gate handles focus even between React commits.
  // Pause belongs to local listening, not to the station-specific replay buffer.
  const { audio, replay, context } = useFmReplay(playerKey, isFm, enabled && (!isFm || !!station), output.volume, muted, mediaPaused, eq, outputGate);
  const sink = useReceiverSink(audio, context, playerKey);
  const resumeAudio = useCallback(() => {
    claimOutput();
    setMediaPaused(false);
    if (!enabled) setJoined(session.id);
    else if (source && resume) setAttempt((value) => value + 1);
  }, [claimOutput, enabled, resume, session.id, source]);
  const confirmed = isFm ? session.activeStation : "activeChannel" in session ? session.activeChannel : null;
  const confirmedLabel = confirmed && ("name" in confirmed ? confirmed.name : confirmed.label);
  const title = confirmed ? [...new Set([confirmedLabel, `${confirmed.freqMhz} MHz`].filter(Boolean))].join(" · ") : moduleName(session.module);
  const mediaSupported = useReceiverMediaSession(title, ownsOutput && enabled && !!source && (!isFm || !!station),
    mediaPaused || (!replay && muted), setMediaPaused, resumeAudio);
  const [capabilities, setCapabilities] = useState({ fm: false, native: false });
  useEffect(() => {
    const supported = typeof window.AudioContext === "function";
    setCapabilities({ native: supported, fm: supported && window.isSecureContext && typeof window.AudioWorkletNode === "function" });
  }, []);
  const eqSupported = isFm ? capabilities.fm : capabilities.native;
  useEffect(() => {
    const original = document.title;
    const next = `${title} · HackRF WebUI`;
    const apply = () => { if (document.title !== next) document.title = next; };
    apply();
    // Next can replace the title element on client navigation without remounting RX.
    const observer = new MutationObserver(apply);
    observer.observe(document.head, { subtree: true, childList: true, characterData: true });
    return () => { observer.disconnect(); if (document.title === next) document.title = original; };
  }, [title]);
  useEffect(() => {
    const player = audio.current!;
    setResume(false);
    if (!source || !enabled || (session.kind === "fm" && !station)) return;
    let live = true;
    const fail = () => { if (live) setResume(true); };
    const detach = station ? attachFmStream(player, session.id, fail) : undefined;
    if (!station) player.setAttribute("src", source);
    void player.play().catch(fail);
    return () => {
      live = false;
      detach?.();
      player.pause();
      player.removeAttribute("src");
      player.load();
    };
  }, [source, enabled, station, session.kind, session.id, audio, attempt]);
  useEffect(() => {
    setFailure("");
    setStopping(false);
    setMediaPaused(false);
    setSettingsOpen(false);
  }, [session.id]);
  const audioModule = session.kind !== "ais" && session.kind !== "adsb";
  const listenHere = enabled && !ownsOutput;
  const showListen = audioModule && (!enabled || resume || listenHere || (mediaPaused && !replay));
  const listenLabel = listenHere ? "Listen in this tab" : "Resume receiver audio";
  const state = offline ? "Reconnecting" : fm?.scan ? "Scanning" : scanning && session.state === "monitoring" ? "Scanning" : session.state;
  const name = moduleName(session.module);
  return (
    <section aria-label="Active receiver" className="rx-bar" onKeyDown={(event) => {
      if (event.key === "Escape" && settingsOpen) { setSettingsOpen(false); settingsButton.current?.focus(); }
    }}>
      <Link href={getAppModulePath(session.module)} title={`Return to ${name}`} className="rx-station">
        <span className="rx-id">RX · {name}</span>
        <strong className="font-mono tabular-nums">{freq ? `${Number(freq.toFixed(6))} MHz` : "Tuning…"}</strong>
        <span className="min-w-0 truncate text-slate-200">
          <span className="block truncate max-[760px]:leading-[13px]">{label}</span>
          {liveText && <span className="block truncate text-xs text-teal-300 max-[760px]:leading-[13px]" title={liveText}>Live RDS · {liveText}</span>}
        </span>
      </Link>
      <span className="rx-state" data-state={state} title={session.lastError ?? session.message}>
        {recording && <b className="mr-2 text-rose-300">REC</b>}{state}
      </span>
      <audio key={playerKey} ref={audio} preload="none" onError={() => setResume(true)} onEnded={() => setResume(true)} />
      {station && replay && freq ? <FmReplay key={`replay:${station}`} node={replay} frequency={freq} paused={mediaPaused} setPaused={setMediaPaused} />
        : isFm && enabled && capabilities.fm && !resume && (
          <div className="fm-replay fm-replay-placeholder" aria-hidden="true" data-expanded="false">
            {session.scan ? "Scanning FM…" : session.seeking ? "Searching FM…" : session.pendingStation ? "Tuning…" : "Live FM"}
          </div>
        )}
      {audioModule && (
        <div className="rx-sound">
          {showListen && <button type="button" aria-label={listenLabel} title={listenLabel} onClick={resumeAudio}>
            <RadioIcon name="play" />
          </button>}
          <button type="button" aria-label={muted ? "Unmute receiver" : "Mute receiver"} onClick={() => setMuted(!muted)}>
            <RadioIcon name={output.muted || !volume ? "muted" : "speaker"} />
          </button>
          <input aria-label="Receiver volume" className="rf-slider" type="range" min={0} max={1} step={0.01} value={volume}
            onChange={(event) => changePreference({ volume: event.target.valueAsNumber })} />
          <button type="button" ref={settingsButton} aria-label="Audio settings" title="Audio settings" aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen(!settingsOpen)}>
            <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
              <path d="M4 6h7m4 0h5M4 12h3m4 0h9M4 18h10m4 0h2M11 4v4M7 10v4m7 2v4" />
            </svg>
          </button>
        </div>
      )}
      <button type="button" aria-label="Stop receiver" className="rx-stop" disabled={stopping} onClick={async () => {
        setStopping(true);
        try { await stop(session.id); }
        catch { setFailure("Stop failed. Retry."); }
        finally { setStopping(false); }
      }}><RadioIcon name="stop" />{stopping ? "Stopping…" : "Stop"}</button>
      {audioModule && settingsOpen && <div role="group" aria-label="Receiver audio settings" className="rx-audio-settings">
        <label>Equalizer <select value={eq} disabled={!eqSupported}
          onChange={(event) => changePreference({ eq: event.target.value as ListeningPreference["eq"] })}>
          <option value="flat">Flat</option><option value="voice">Voice</option><option value="music">Music</option>
        </select></label>
        {sink.supported && sink.outputs.length > 0 && <label>Audio output <select disabled={sink.busy}
          value={sink.device?.deviceId ?? ""} onChange={(event) => void sink.choose(sink.outputs.find((item) => item.deviceId === event.target.value) ?? null)}>
          <option value="">System default</option>
          {sink.outputs.map((item, index) => <option key={item.deviceId} value={item.deviceId}>{item.label || `Output ${index + 1}`}</option>)}
        </select></label>}
        {sink.supported && sink.picker && <button type="button" disabled={sink.busy} onClick={() => void sink.choose("picker")}>Choose audio output</button>}
        {sink.device && <button type="button" disabled={sink.busy || !sink.supported} onClick={() => void sink.choose(null)}>Use system default</button>}
        <span className="rx-audio-status" role="status">{[
          !ownsOutput && "Listening is off in this tab",
          ducked && "Receiver lowered while a clip plays",
          (!eqSupported || (isFm && resume)) && "Equalizer unavailable",
          isFm && !capabilities.fm && "FM replay unavailable",
          (!sink.supported || (!sink.picker && !sink.outputs.length)) && "Output selection unavailable; using the system default",
          !mediaSupported && "System media controls unavailable",
          sink.error,
        ].filter(Boolean).join(" · ")}</span>
      </div>}
      {failure && <span role="alert" className="text-rose-200">{failure}</span>}
    </section>
  );
}

type ReceiverView = { session: RadioSessionSnapshot | null; rejection: string };
type PendingPreferences = Partial<Record<RadioSessionModule, Partial<ListeningPreference>>>;

/** Local edits that storage has not accepted yet, over the last stored values. */
function withPending(stored: ListeningPreferences, pending: PendingPreferences): ListeningPreferences {
  const next = { ...stored };
  for (const id of Object.keys(pending) as RadioSessionModule[]) {
    next[id] = { ...listeningPreference(stored, id), ...pending[id] };
  }
  return next;
}

// Keep a rejected tune visible across telemetry only while the same station
// is still playing. A retry in another tab only reaches us via SSE or polling.
function receiverView(previous: ReceiverView, session: RadioSessionSnapshot | null, rejection?: string): ReceiverView {
  const last = previous.session;
  const unchanged = session?.kind === "fm" && last?.kind === "fm" && session.id === last.id
    && session.streamId === last.streamId && session.state === "active" && !session.pendingStation
    && session.activeStation?.id === last.activeStation?.id && session.activeStation?.freqMhz === last.activeStation?.freqMhz;
  return { session, rejection: rejection ?? (unchanged ? previous.rejection : "") };
}

export function ReceiverProvider({ children }: { children: ReactNode }) {
  const [{ session, rejection }, setView] = useState<ReceiverView>({ session: null, rejection: "" });
  const [offline, setOffline] = useState(false);
  const [preferences, setPreferences] = useState<ListeningPreferences>({});
  const storedRef = useRef<ListeningPreferences>({});
  const pendingRef = useRef<PendingPreferences>({});
  const preference = listeningPreference(preferences, session?.module);
  const activeModule = session?.module;
  useEffect(() => {
    try { storedRef.current = parseListeningPreferences(localStorage.getItem(LISTENING_PREFS_KEY)); }
    catch { /* Listening still works without storage. */ }
    setPreferences(withPending(storedRef.current, pendingRef.current));
  }, []);
  const changePreference = useCallback((patch: Partial<ListeningPreference>) => {
    if (!activeModule) return;
    const pending = { ...pendingRef.current, [activeModule]: { ...pendingRef.current[activeModule], ...patch } };
    pendingRef.current = pending;
    try {
      // A different tab may have edited other fields since our last read.
      storedRef.current = parseListeningPreferences(localStorage.getItem(LISTENING_PREFS_KEY));
      const next = withPending(storedRef.current, pending);
      localStorage.setItem(LISTENING_PREFS_KEY, JSON.stringify(next));
      storedRef.current = next;
      pendingRef.current = {};
    } catch { /* Keep unsaved fields until a later write succeeds. */ }
    setPreferences(withPending(storedRef.current, pendingRef.current));
  }, [activeModule]);
  const setMuted = useCallback((muted: boolean) => changePreference({ muted }), [changePreference]);
  const { ownsOutput, claimOutput, release, outputGate } = useReceiverAudioFocus();
  const { ducked, trackCapture } = useCaptureDucking();
  const [localId, setLocalId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<SwitchRequest | null>(null);
  const starting = useRef(false);
  const listeners = useRef(new Map<SessionListener, ((id: string) => void) | undefined>());
  const generation = useRef(0);
  const id = session?.id;
  useEffect(() => {
    if (!session || session.kind === "ais" || session.kind === "adsb") release();
  }, [session, release]);
  const subscribe = useCallback<Receiver["subscribe"]>((listener, onDisconnect) => {
    const all = listeners.current;
    all.set(listener, onDisconnect);
    return () => { all.delete(listener); };
  }, []);
  const refresh = useCallback(async () => {
    const ticket = ++generation.current;
    try {
      const [current] = await listRadioSessions();
      if (ticket !== generation.current) return;
      setView((prev) => current && prev.session?.id === current.id && prev.session.updatedAt >= current.updatedAt
        ? prev : receiverView(prev, current ?? null));
      setOffline(false);
    } catch (error) {
      if (ticket === generation.current) setOffline(true);
      throw error;
    }
  }, []);
  useEffect(() => {
    let live = true;
    let timer: number;
    const check = async () => {
      await refresh().catch(() => undefined);
      if (live) timer = window.setTimeout(check, document.hidden ? 10000 : 3000);
    };
    const onVisible = () => { if (!document.hidden) void refresh().catch(() => undefined); };
    void check();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);
  useEffect(() => {
    if (!id) return;
    const source = new EventSource(appendApiToken(`/api/radio/sessions/${encodeURIComponent(id)}/events`));
    const accept = (snapshot: RadioSessionSnapshot, rejected?: string) => {
      setView((prev) => prev.session?.id === id && snapshot.id === id && snapshot.updatedAt >= prev.session.updatedAt
        ? receiverView(prev, snapshot, rejected) : prev);
    };
    source.addEventListener("snapshot", (e) => {
      const snapshot: RadioSessionSnapshot = JSON.parse(e.data);
      if (snapshot.id !== id) return;
      accept(snapshot);
      for (const listener of listeners.current.keys()) listener({ type: "snapshot", sessionId: id, snapshot });
    });
    const onEvent = (e: MessageEvent) => {
      const event: RadioSessionEvent = JSON.parse(e.data);
      if (event.sessionId !== id || event.snapshot.id !== id) return;
      const rejected = event.type === "session-error" && event.snapshot.kind === "fm" && event.snapshot.state === "active"
        ? event.message : undefined;
      accept(event.snapshot, rejected);
      for (const listener of listeners.current.keys()) listener(event);
    };
    source.addEventListener("activity", onEvent);
    source.addEventListener("session-error", onEvent);
    source.onerror = () => {
      for (const onDisconnect of listeners.current.values()) onDisconnect?.(id);
      void refresh().catch(() => undefined);
    };
    return () => source.close();
  }, [id, refresh]);
  const start = useCallback(async (request: CreateRadioSessionRequest, options?: { confirmReplacement?: boolean }) => {
    if (starting.current) throw new Error("A receiver change is already pending.");
    starting.current = true;
    setNotice("");
    try {
      const [owner] = await listRadioSessions();
      const retuneFm = request.kind === "fm" && owner?.kind === "fm";
      if (owner && (owner.module !== request.module || (options?.confirmReplacement && !retuneFm))) {
        const accepted = await new Promise<boolean>((resolve) => setPending({ from: owner.module, to: request.module, resolve }));
        if (!accepted) throw new DOMException("", "AbortError");
      }
      const next = retuneFm
        ? await updateRadioSession(owner.id, { controls: request.controls, station: request.station, site: request.site })
        : await createRadioSession(request, owner?.id ?? "idle");
      generation.current++;
      if (next.kind !== "ais" && next.kind !== "adsb") claimOutput(!retuneFm);
      setView({ session: next, rejection: "" });
      setLocalId(next.id);
      setOffline(false);
      return next;
    } catch (error) {
      if (error instanceof Error && error.message) setNotice(error.message);
      void refresh().catch(() => undefined);
      throw error;
    } finally {
      starting.current = false;
    }
  }, [refresh, claimOutput]);
  const stop = useCallback(async (target: string) => {
    try {
      await stopRadioSession(target);
      generation.current++;
      setView((prev) => prev.session?.id === target ? { session: null, rejection: "" } : prev);
    } finally {
      void refresh().catch(() => undefined);
    }
  }, [refresh]);
  const tuningError = session?.kind === "fm" && session.state === "error" && session.pendingStation ? session.lastError : null;
  return (
    <ReceiverContext.Provider value={{ session, offline, muted: preference.muted, setMuted, refresh, start, stop, subscribe }}>
      {session && <ReceiverBar session={session} listen={session.id === localId} ownsOutput={ownsOutput}
        claimOutput={claimOutput} outputGate={outputGate} ducked={ducked} preference={preference} changePreference={changePreference} />}
      {tuningError ? (
        <div role="alert" className="shrink-0 bg-rose-950 px-4 py-2 text-sm text-rose-100">{tuningError}</div>
      ) : (notice || rejection) && (
        <div role="alert" className="flex shrink-0 items-center justify-between gap-2 bg-rose-950 px-4 py-2 text-sm text-rose-100">
          {notice || rejection}
          <button type="button" className="shrink-0 underline" onClick={() => {
            setNotice("");
            setView((prev) => ({ ...prev, rejection: "" }));
          }}>Dismiss</button>
        </div>
      )}
      <CapturePlayback.Provider value={trackCapture}>{children}</CapturePlayback.Provider>
      {pending && <SwitchDialog request={pending} finish={(ok) => { setPending(null); pending.resolve(ok); }} />}
    </ReceiverContext.Provider>
  );
}
