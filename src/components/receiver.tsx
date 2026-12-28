"use client";

import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { attachFmStream } from "@/lib/fm-live";
import { FmReplay, useFmReplay } from "@/components/fm-replay";
import { RadioIcon } from "@/components/radio-icon";
import { appendApiToken } from "@/lib/api-client";
import { formatRadioSessionAudioUrl } from "@/lib/narrowband";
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
  subscribe: (listener: SessionListener) => () => void;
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
function ReceiverBar({ session, listen }: { session: RadioSessionSnapshot; listen: boolean }) {
  const { stop, offline, muted, setMuted } = useReceiver();
  const [volume, setVolume] = useState(1);
  const [resume, setResume] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [stopping, setStopping] = useState(false);
  const [failure, setFailure] = useState("");
  const { label, freq } = tuning(session);
  const scanning = "mode" in session && session.mode === "scan";
  const recording = "recording" in session && session.recording;
  const audible = session.audioAvailable && (!scanning || session.state === "locked" || session.state === "active");
  const source = audible ? formatRadioSessionAudioUrl(session.id) : null;
  const [joined, setJoined] = useState<string | null>(null);
  const enabled = listen || joined === session.id;
  // A new element flushes browser-decoded audio on retune; the RF session stays put.
  const station = session.kind === "fm" && enabled && source && session.activeStation && !session.pendingStation
    ? `${session.id}:${session.streamId}:${session.activeStation.freqMhz}:${attempt}` : null;
  const { audio, replay } = useFmReplay(station, volume, muted);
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
  }, [session.id]);
  const state = offline ? "Reconnecting" : scanning && session.state === "monitoring" ? "Scanning" : session.state;
  const name = moduleName(session.module);
  return (
    <section aria-label="Active receiver" className="rx-bar">
      <Link href={getAppModulePath(session.module)} title={`Return to ${name}`} className="rx-station">
        <span className="rx-id">RX · {name}</span>
        <strong className="font-mono tabular-nums">{freq ? `${Number(freq.toFixed(6))} MHz` : "Tuning…"}</strong>
        <span className="min-w-0 truncate text-slate-200">{label}</span>
      </Link>
      <span className="rx-state" data-state={state} title={session.lastError ?? session.message}>
        {recording && <b className="mr-2 text-rose-300">REC</b>}{state}
      </span>
      <audio key={station ?? "native"} ref={audio} preload="none" onError={() => setResume(true)} onEnded={() => setResume(true)} />
      {station && replay && freq && <FmReplay key={`replay:${station}`} node={replay} frequency={freq} />}
      {session.kind !== "ais" && session.kind !== "adsb" && (
        <div className="rx-sound">
          {(!enabled || resume) && <button type="button" aria-label="Resume receiver audio" title="Resume audio" onClick={() => {
            setJoined(session.id);
            if (source && enabled) setAttempt((value) => value + 1);
          }}><RadioIcon name="play" /></button>}
          <button type="button" aria-label={muted ? "Unmute receiver" : "Mute receiver"} onClick={() => setMuted(!muted)}>
            <RadioIcon name={muted || !volume ? "muted" : "speaker"} />
          </button>
          <input aria-label="Receiver volume" className="rf-slider" type="range" min={0} max={1} step={0.01} value={volume}
            onChange={(event) => { setVolume(event.target.valueAsNumber); setMuted(false); }} />
        </div>
      )}
      <button type="button" aria-label="Stop receiver" className="rx-stop" disabled={stopping} onClick={async () => {
        setStopping(true);
        try { await stop(session.id); }
        catch { setFailure("Stop failed. Retry."); }
        finally { setStopping(false); }
      }}><RadioIcon name="stop" />{stopping ? "Stopping…" : "Stop"}</button>
      {failure && <span role="alert" className="text-rose-200">{failure}</span>}
    </section>
  );
}

type ReceiverView = { session: RadioSessionSnapshot | null; rejection: string };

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
  const [muted, setMuted] = useState(false);
  const [localId, setLocalId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<SwitchRequest | null>(null);
  const starting = useRef(false);
  const listeners = useRef(new Set<SessionListener>());
  const generation = useRef(0);
  const id = session?.id;
  const subscribe = useCallback((listener: SessionListener) => {
    const all = listeners.current;
    all.add(listener);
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
    source.addEventListener("snapshot", (e) => accept(JSON.parse(e.data)));
    const onEvent = (e: MessageEvent) => {
      const event: RadioSessionEvent = JSON.parse(e.data);
      if (event.sessionId !== id || event.snapshot.id !== id) return;
      const rejected = event.type === "session-error" && event.snapshot.kind === "fm" && event.snapshot.state === "active"
        ? event.message : undefined;
      accept(event.snapshot, rejected);
      for (const listener of listeners.current) listener(event);
    };
    source.addEventListener("activity", onEvent);
    source.addEventListener("session-error", onEvent);
    source.onerror = () => { void refresh().catch(() => undefined); };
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
        ? await updateRadioSession(owner.id, { controls: request.controls, station: request.station })
        : await createRadioSession(request, owner?.id ?? "idle");
      generation.current++;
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
  }, [refresh]);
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
    <ReceiverContext.Provider value={{ session, offline, muted, setMuted, refresh, start, stop, subscribe }}>
      {session && <ReceiverBar session={session} listen={session.id === localId} />}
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
      {children}
      {pending && <SwitchDialog request={pending} finish={(ok) => { setPending(null); pending.resolve(ok); }} />}
    </ReceiverContext.Provider>
  );
}
