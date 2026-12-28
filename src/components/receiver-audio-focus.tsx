"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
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

// Output code checks this synchronous gate as well as React's ownership state.
export type ReceiverOutputGate = {
  isAllowed: () => boolean;
  bind: (apply: () => void) => () => void;
};
type LockRequest = { claim?: AudioClaim; controller: AbortController; unlock?: () => void };

export function useReceiverAudioFocus() {
  const tab = useRef("");
  const current = useRef<AudioClaim | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const locks = useRef<LockManager | undefined>(undefined);
  const request = useRef<LockRequest | null>(null);
  const allowedOutput = useRef(false);
  const applyOutput = useRef<(() => void) | null>(null);
  const outputGate = useMemo<ReceiverOutputGate>(() => ({
    isAllowed: () => allowedOutput.current,
    bind: (apply) => {
      applyOutput.current = apply;
      return () => { if (applyOutput.current === apply) applyOutput.current = null; };
    },
  }), []);
  const [ownsOutput, setOwnsOutput] = useState(false);
  const allowOutput = useCallback((allowed: boolean) => {
    if (allowedOutput.current === allowed) return;
    allowedOutput.current = allowed;
    applyOutput.current?.();
    setOwnsOutput(allowed);
  }, []);
  const relinquish = useCallback(() => {
    // Do not wait for a React commit to silence the native player or Web Audio.
    allowOutput(false);
    const pending = request.current;
    request.current = null;
    if (pending?.unlock) pending.unlock();
    else pending?.controller.abort();
  }, [allowOutput]);
  const accept = useCallback((incoming: AudioClaim) => {
    const latest = updateAudioClaim(current.current, incoming);
    if (latest === current.current) return;
    current.current = latest;
    const running = request.current;
    if (!locks.current) {
      // Older browsers keep the existing best-effort election, not exclusion.
      allowOutput(latest.tab === tab.current && !latest.released);
    } else if (running && latest.tab !== tab.current && !latest.released
      && (!running.claim || updateAudioClaim(running.claim, latest) === latest)) {
      relinquish();
    }
  }, [allowOutput, relinquish]);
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
    const latest = current.current;
    const claim = { tab: tab.current, sequence: Math.max(Date.now(), (latest?.sequence ?? 0) + 1) };
    const manager = locks.current;
    if (!manager) {
      if (allowedOutput.current || (!takeOver && latest && !latest.released)) return;
      publish(claim);
      return;
    }
    if (request.current) return;
    const pending: LockRequest = { claim: takeOver ? claim : undefined, controller: new AbortController() };
    request.current = pending;
    // Takeovers queue cooperatively; retunes only try an idle lock. Notices
    // ask the previous owner to yield, but can never grant audible output.
    const options = takeOver ? { signal: pending.controller.signal } : { ifAvailable: true };
    void manager.request(AUDIO_CLAIM_KEY, options, (lock) => {
      if (!lock || request.current !== pending) return;
      return new Promise<void>((unlock) => {
        pending.unlock = unlock;
        allowOutput(true);
      });
    }).catch(() => {
      // Cancellation or denied lock access never bypasses exclusion.
    }).finally(() => {
      if (request.current === pending) relinquish();
    });
    if (takeOver) publish(claim);
  }, [allowOutput, publish, readStored, relinquish]);
  const release = useCallback(() => {
    readStored();
    relinquish();
    const latest = current.current;
    if (latest?.tab === tab.current && !latest.released) publish({ ...latest, released: true });
  }, [publish, readStored, relinquish]);
  useEffect(() => {
    tab.current ||= globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
    locks.current = navigator.locks;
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
  return { ownsOutput, claimOutput, release, outputGate };
}
