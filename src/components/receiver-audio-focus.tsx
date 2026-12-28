"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { AUDIO_CLAIM_KEY, parseAudioClaim, updateAudioClaim, type AudioClaim } from "@/lib/receiver-audio";

/** Each mounted capture supplies its own token so an unrelated pause cannot undo ducking. */
export const CapturePlayback = createContext<((clip: symbol, playing: boolean) => void) | null>(null);
export const useCapturePlayback = () => useContext(CapturePlayback);

const clipChannelKey = "hackrf-webui.capture-playback.v1";
const clipLeaseMs = 90_000; // Hidden tabs can have their timers throttled to once a minute.
type ClipNotice = { tab: string; sequence: number; playing: boolean; query?: boolean };

function clipNotice(raw: unknown): ClipNotice | null {
  try {
    const notice = typeof raw === "string" ? JSON.parse(raw) : raw;
    return typeof notice?.tab === "string" && Number.isSafeInteger(notice.sequence)
      && typeof notice.playing === "boolean" ? notice : null;
  } catch { return null; }
}

export function useCaptureDucking() {
  const localClips = useRef(new Set<symbol>());
  const send = useRef<((playing: boolean) => void) | null>(null);
  const [local, setLocal] = useState(false);
  const [remote, setRemote] = useState(false);
  const trackCapture = useCallback((clip: symbol, playing: boolean) => {
    const wasPlaying = localClips.current.size > 0;
    if (playing) localClips.current.add(clip);
    else localClips.current.delete(clip);
    const isPlaying = localClips.current.size > 0;
    if (wasPlaying !== isPlaying) {
      setLocal(isPlaying);
      send.current?.(isPlaying);
    }
  }, []);
  useEffect(() => {
    const tab = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
    let channel: BroadcastChannel | null = null;
    let sequence = 0;
    let timer: number | undefined;
    let foregroundDocument = true;
    const peers = new Map<string, { sequence: number; playing: boolean; expires: number }>();
    const publish = (playing: boolean, query = false) => {
      const message = { tab, sequence: ++sequence, playing, query };
      try { localStorage.setItem(clipChannelKey, JSON.stringify(message)); } catch { /* Optional storage. */ }
      channel?.postMessage(message);
    };
    const refresh = () => {
      window.clearTimeout(timer);
      let expiry = Infinity;
      let playing = false;
      for (const [peer, state] of peers) {
        if (state.expires <= Date.now()) peers.delete(peer);
        else { expiry = Math.min(expiry, state.expires); playing ||= state.playing; }
      }
      setRemote(playing);
      if (Number.isFinite(expiry)) timer = window.setTimeout(refresh, Math.max(0, expiry - Date.now()));
    };
    const receive = (raw: unknown) => {
      const notice = clipNotice(raw);
      if (!notice || notice.tab === tab || notice.sequence <= (peers.get(notice.tab)?.sequence ?? 0)) return;
      peers.set(notice.tab, { sequence: notice.sequence, playing: notice.playing, expires: Date.now() + clipLeaseMs });
      refresh();
      if (notice.query && foregroundDocument && localClips.current.size) publish(true);
    };
    try {
      channel = new BroadcastChannel(clipChannelKey);
      channel.onmessage = ({ data }) => receive(data);
    } catch { /* Storage events provide the other transport. */ }
    send.current = (playing) => { if (foregroundDocument) publish(playing); };
    const storage = (event: StorageEvent) => { if (event.key === clipChannelKey) receive(event.newValue); };
    const hide = () => {
      foregroundDocument = false;
      if (localClips.current.size) publish(false);
    };
    const show = () => { foregroundDocument = true; publish(localClips.current.size > 0, true); };
    window.addEventListener("storage", storage);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    const heartbeat = window.setInterval(() => {
      if (foregroundDocument && localClips.current.size) publish(true);
    }, 10_000);
    show();
    return () => {
      hide();
      send.current = null;
      window.clearTimeout(timer);
      window.clearInterval(heartbeat);
      window.removeEventListener("storage", storage);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      channel?.close();
    };
  }, []);
  return { ducked: local || remote, trackCapture };
}

export function useReceiverAudioFocus() {
  const tab = useRef("");
  const current = useRef<AudioClaim | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const [ownsOutput, setOwnsOutput] = useState(false);
  const accept = useCallback((incoming: AudioClaim) => {
    current.current = updateAudioClaim(current.current, incoming);
    setOwnsOutput(current.current.tab === tab.current && !current.current.released);
  }, []);
  const readStored = useCallback(() => {
    try {
      const stored = parseAudioClaim(localStorage.getItem(AUDIO_CLAIM_KEY));
      if (stored) accept(stored);
    } catch { /* BroadcastChannel remains available in some storage-restricted browsers. */ }
  }, [accept]);
  const publish = useCallback((claim: AudioClaim) => {
    accept(claim);
    try { localStorage.setItem(AUDIO_CLAIM_KEY, JSON.stringify(claim)); } catch { /* Storage is optional. */ }
    channel.current?.postMessage(claim);
  }, [accept]);
  const claimOutput = useCallback((takeOver = true) => {
    if (!tab.current) return;
    readStored();
    const owner = current.current;
    if (owner?.tab === tab.current && !owner.released) return;
    if (!takeOver && owner && !owner.released) return;
    publish({ tab: tab.current, sequence: Math.max(Date.now(), (owner?.sequence ?? 0) + 1) });
  }, [publish, readStored]);
  const release = useCallback(() => {
    readStored();
    const owner = current.current;
    if (owner?.tab === tab.current && !owner.released) publish({ ...owner, released: true });
  }, [publish, readStored]);
  useEffect(() => {
    tab.current ||= globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
    const receive = (raw: unknown) => {
      const claim = parseAudioClaim(raw);
      if (claim) accept(claim);
    };
    try {
      channel.current = new BroadcastChannel(AUDIO_CLAIM_KEY);
      channel.current.onmessage = ({ data }) => receive(data);
    } catch { /* Storage events provide the other transport. */ }
    const storage = (event: StorageEvent) => { if (event.key === AUDIO_CLAIM_KEY) receive(event.newValue); };
    window.addEventListener("storage", storage);
    window.addEventListener("pagehide", release);
    window.addEventListener("pageshow", readStored);
    readStored();
    return () => {
      release();
      window.removeEventListener("storage", storage);
      window.removeEventListener("pagehide", release);
      window.removeEventListener("pageshow", readStored);
      channel.current?.close();
      channel.current = null;
    };
  }, [accept, readStored, release]);
  return { ownsOutput, claimOutput, release };
}
