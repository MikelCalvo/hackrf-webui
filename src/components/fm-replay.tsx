"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReceiverOutputGate } from "@/components/receiver-audio-focus";
import { RadioIcon } from "@/components/radio-icon";
import { createListeningOutput, type Equalizer } from "@/lib/receiver-audio";
import {
  clipFileName, encodeWavPcm16, FM_REPLAY_DEFAULT_SECONDS, FM_REPLAY_OPTIONS,
  FM_REPLAY_STORAGE_KEY, formatClock, formatReplayOffset, parseReplayPreference, type ReplayStatus,
} from "@/lib/fm-replay";
import "./fm-replay.css";

function preference() {
  try { return parseReplayPreference(localStorage.getItem(FM_REPLAY_STORAGE_KEY)); }
  catch { return FM_REPLAY_DEFAULT_SECONDS; }
}

/** For FM, attach only after loading the worklet. A failed load leaves native audio intact. */
export function useFmReplay(playerKey: string, fm: boolean, enabled: boolean, volume: number, muted: boolean, paused: boolean,
  eq: Equalizer, outputGate: ReceiverOutputGate) {
  const audio = useRef<HTMLAudioElement>(null);
  const [graph, setGraph] = useState<{ key: string; context: AudioContext; replay: AudioWorkletNode | null } | null>(null);
  const output = useRef<{ player: HTMLAudioElement; stage: ReturnType<typeof createListeningOutput>; replay?: AudioWorkletNode } | null>(null);
  const settings = useRef({ volume, muted, paused, eq });
  const applyOutput = useCallback((player: HTMLAudioElement, forceMute = false) => {
    const { volume, muted, paused, eq } = settings.current;
    const silent = forceMute || muted || paused || !outputGate.isAllowed();
    if (output.current?.player === player) output.current.stage.apply(silent ? 0 : volume, eq);
    else {
      player.volume = volume;
      player.muted = silent;
    }
  }, [outputGate]);
  useLayoutEffect(() => {
    const player = audio.current!;
    const unbind = outputGate.bind(() => applyOutput(player));
    return () => {
      applyOutput(player, true);
      unbind();
    };
  }, [playerKey, outputGate, applyOutput]);
  useLayoutEffect(() => {
    const player = audio.current!;
    const pauseChanged = settings.current.paused !== paused;
    settings.current = { volume, muted, paused, eq };
    applyOutput(player);
    if (pauseChanged && output.current?.player === player) {
      output.current.replay?.port.postMessage({ type: paused ? "pause" : "play" });
    }
  }, [volume, muted, paused, eq, playerKey, enabled, applyOutput]);

  // Avoid rerouting native radio if it is flat. Once routed, keep the same
  // graph until the element is replaced (a MediaElementSource cannot be undone).
  const route = fm || eq !== "flat" || graph?.key === playerKey;
  useEffect(() => {
    const player = audio.current!;
    if (!enabled || !route || !window.AudioContext) return;
    const canReplay = fm && window.isSecureContext && !!window.AudioWorkletNode;
    if (fm && !canReplay) return;
    let context: AudioContext;
    try { context = new AudioContext(fm ? { sampleRate: 48000, latencyHint: "playback" } : { latencyHint: "playback" }); }
    catch { return; }
    let disposed = false;
    let processor: AudioWorkletNode | undefined;
    const attach = async () => {
      try {
        if (canReplay) await context.audioWorklet.addModule("/fm-replay.js");
        if (disposed || context.state !== "running") return;
        const { volume, muted, paused, eq } = settings.current;
        if (canReplay) processor = new AudioWorkletNode(context, "fm-replay", {
          outputChannelCount: [1], processorOptions: { seconds: preference(), paused },
        });
        const stage = createListeningOutput(context);
        stage.apply(muted || paused || !outputGate.isAllowed() ? 0 : volume, eq);
        processor?.connect(stage.input);
        const source = context.createMediaElementSource(player);
        source.connect(processor ?? stage.input);
        output.current = { player, stage, replay: processor };
        // The element must feed the FM ring at full level. EQ, ducking and tab
        // coordination affect only output; exported samples bypass them all.
        player.volume = 1;
        player.muted = false;
        if (processor) processor.onprocessorerror = () => {
          source.disconnect();
          source.connect(stage.input);
          if (output.current?.player === player) output.current.replay = undefined;
          setGraph({ key: playerKey, context, replay: null });
        };
        setGraph({ key: playerKey, context, replay: processor ?? null });
      } catch {
        if (!disposed) void context.close();
      }
    };
    const start = () => {
      if (context.state === "running") void attach();
      else void context.resume().then(attach, () => undefined);
    };
    if (player.paused || player.readyState < 3) player.addEventListener("playing", start, { once: true });
    else start();
    return () => {
      disposed = true;
      player.removeEventListener("playing", start);
      if (processor) {
        processor.onprocessorerror = null;
        processor.port.close();
        processor.disconnect();
      }
      if (output.current?.player === player) {
        output.current.stage.apply(0, settings.current.eq);
        output.current = null;
      }
      setGraph(null);
      if (context.state !== "closed") void context.close();
    };
  }, [playerKey, fm, enabled, route, outputGate]);
  const active = graph?.key === playerKey ? graph : null;
  return { audio, replay: active?.replay ?? null, context: active?.context ?? null };
}

const empty: ReplayStatus = { available: 0, behind: 0, written: 0, capacity: 0, live: true, paused: false };

function download(samples: Int16Array[], rate: number, frequency: number, start: Date) {
  const url = URL.createObjectURL(new Blob([encodeWavPcm16(samples, rate)], { type: "audio/wav" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = clipFileName(frequency, start);
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type Selection = { from: number; to: number };

export function FmReplay({ node, frequency, paused, setPaused }: {
  node: AudioWorkletNode; frequency: number; paused: boolean; setPaused: (paused: boolean) => void;
}) {
  const rate = node.context.sampleRate;
  const [status, setStatus] = useState(empty);
  const [seconds, setSeconds] = useState(preference);
  const [open, setOpen] = useState(false);
  const [clip, setClip] = useState<Selection | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const copy = useRef<((samples: Int16Array, frame: number) => void) | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const save = useRef<HTMLButtonElement>(null);
  const behind = status.behind / rate;
  const available = status.available / rate;
  const delay = Math.round(behind * 10) / 10;
  const label = status.live ? "LIVE" : behind < 0.5 ? "−0:00" : formatReplayOffset(behind);
  const send = (type: string, values = {}) => node.port.postMessage({ type, ...values });
  function goLive() {
    send("live");
    setPaused(false);
  }

  useEffect(() => {
    const onMessage = ({ data }: MessageEvent) => {
      if (data.type === "status") setStatus(data);
      if (data.type === "copy") copy.current?.(data.samples, data.start);
    };
    node.port.addEventListener("message", onMessage);
    node.port.start();
    return () => { node.port.removeEventListener("message", onMessage); copy.current = null; };
  }, [node]);
  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(""), 4000);
    return () => window.clearTimeout(timer);
  }, [message]);
  useEffect(() => {
    if (!clip) return;
    const outside = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node) && !save.current?.contains(event.target as Node)) setClip(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setClip(null); save.current?.focus(); }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [clip]);

  function resize(value: number) {
    setSeconds(value);
    send("capacity", { frames: value * rate });
    try { localStorage.setItem(FM_REPLAY_STORAGE_KEY, JSON.stringify({ seconds: value })); }
    catch { setMessage("Buffer changed for this session only"); }
  }
  function seek(value: number) {
    send("seek", { behind: value * rate });
  }
  function exportClip({ from, to }: Selection) {
    if (copy.current || !(from > to && to >= 0)) return;
    setClip(null);
    setBusy(true);
    save.current?.focus();
    const start = new Date(Date.now() - from * 1000);
    const chunks: Int16Array[] = [];
    let remaining = Math.round((from - to) * rate);
    function next(frame?: number) {
      const length = Math.min(remaining, 96_000);
      copy.current = (samples, firstFrame) => {
        if (samples.length !== length) {
          copy.current = null;
          setBusy(false);
          setMessage("Clip expired. Choose a newer range.");
          return;
        }
        chunks.push(samples);
        remaining -= length;
        if (remaining > 0) return next(firstFrame + length);
        copy.current = null;
        setBusy(false);
        download(chunks, rate, frequency, start);
        setMessage(`Saved ${formatClock(from - to)} clip`);
      };
      send("copy", { start: frame, behind: Math.round(from * rate), length });
    }
    next();
  }

  return <>
    <button type="button" className="fm-fold" aria-label="Replay controls" aria-expanded={open}
      onClick={() => { setOpen(!open); setClip(null); }}>
      <RadioIcon name={paused ? "pause" : "rewind"} />{label}
    </button>
    <div role="group" aria-label="FM replay" className="fm-replay" data-expanded={open}>
      <div className="fm-steps">
        <button type="button" aria-label="Back 30 seconds" disabled={!status.available} onClick={() => seek(behind + 30)}>−30</button>
        <button type="button" aria-label="Back 10 seconds" disabled={!status.available} onClick={() => seek(behind + 10)}>−10</button>
        <button type="button" aria-label={paused ? "Play replay" : "Pause replay"} className="fm-pause"
          onClick={() => setPaused(!paused)}><RadioIcon name={paused ? "play" : "pause"} /></button>
        <button type="button" aria-label="Forward 10 seconds" disabled={!status.behind} onClick={() => seek(behind - 10)}>+10</button>
        <button type="button" aria-label="Go live" disabled={status.live && !paused} onClick={goLive} className="fm-live">
          Go live
        </button>
      </div>
      <div className="fm-timeline">
        {paused && <span className="fm-paused">Paused</span>}
        <span role="status" aria-live="off" data-live={status.live}>{label}</span>
        <span title="Buffered audio">{formatClock(available)}</span>
        <input aria-label="Replay position" type="range" min={-Math.round(available * 10) / 10} max="0" step="0.1" value={-delay}
          aria-valuetext={status.live ? "Live" : `${formatClock(behind)} behind live`} onChange={(event) => seek(-event.target.valueAsNumber)} />
        <select aria-label="Replay buffer length" title="Replay buffer length" value={seconds}
          disabled={busy} onChange={(event) => resize(Number(event.target.value))}>
          {FM_REPLAY_OPTIONS.map((item) => <option key={item.seconds} value={item.seconds}>{item.label}</option>)}
        </select>
      </div>
      <button ref={save} className="fm-save" type="button" aria-label="Save clip" title="Save clip as WAV"
        aria-expanded={!!clip} disabled={busy || available < 1}
        onClick={() => { setMessage(""); setClip(clip ? null : { from: Math.min(Math.floor(available), behind >= 1 ? Math.round(behind) : 30), to: 0 }); }}>
        <RadioIcon name="download" /><span>Clip</span>
      </button>
      {clip && <div ref={menu} className="fm-clip" role="group" aria-label="Save buffered audio">
        {behind >= 0.5 && <button type="button" onClick={() => exportClip({ from: behind, to: 0 })}>From {label} to live</button>}
        <form onSubmit={(event) => { event.preventDefault(); exportClip(clip); }}>
          <div className="col-span-2 text-slate-300">Custom range · seconds before live</div>
          <label>Start<input type="number" min="1" max={Math.floor(available)} required value={clip.from || ""}
            onChange={(event) => setClip({ ...clip, from: Number(event.target.value) })} /></label>
          <label>End<input type="number" min="0" max={clip.from - 1} required value={clip.to}
            onChange={(event) => setClip({ ...clip, to: Number(event.target.value) })} /></label>
          <button type="submit" disabled={clip.from <= clip.to || clip.from > available}>Download WAV</button>
        </form>
      </div>}
      {message && <span className="fm-clip" aria-live="polite">{message}</span>}
    </div>
  </>;
}
