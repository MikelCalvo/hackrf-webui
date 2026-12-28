"use client";

import { useEffect, useState } from "react";

export function useReceiverMediaSession(title: string, active: boolean, replay: AudioWorkletNode | null,
  paused: boolean, setPaused: (paused: boolean) => void, resume: () => void) {
  const [supported, setSupported] = useState(false);
  useEffect(() => {
    const media = navigator.mediaSession;
    if (!media || !window.MediaMetadata) return;
    if (!active) {
      setSupported(typeof media.setActionHandler === "function");
      return;
    }
    const toggle = (pause: boolean) => {
      if (replay) replay.port.postMessage({ type: pause ? "pause" : "play" });
      else setPaused(pause);
      if (!pause) resume();
    };
    const actions = [
      ["play", () => toggle(false)], ["pause", () => toggle(true)], ["stop", () => toggle(true)],
    ] as const;
    const installed: MediaSessionAction[] = [];
    for (const [action, handler] of actions) {
      try { media.setActionHandler(action, handler); installed.push(action); }
      catch { /* Individual actions may not be implemented by the browser. */ }
    }
    setSupported(installed.includes("play") && installed.includes("pause"));
    return () => {
      for (const action of installed) media.setActionHandler(action, null);
      media.metadata = null;
      media.playbackState = "none";
    };
  }, [active, replay, setPaused, resume]);
  useEffect(() => {
    if (active && navigator.mediaSession && window.MediaMetadata) {
      navigator.mediaSession.metadata = new MediaMetadata({ title, artist: "HackRF WebUI" });
    }
  }, [active, title, replay, setPaused, resume]);
  useEffect(() => {
    if (!active || !navigator.mediaSession) return;
    const media = navigator.mediaSession;
    if (!replay) { media.playbackState = paused ? "paused" : "playing"; return; }
    const status = ({ data }: MessageEvent) => {
      if (data.type === "status") media.playbackState = data.paused ? "paused" : "playing";
    };
    replay.port.addEventListener("message", status);
    return () => replay.port.removeEventListener("message", status);
  }, [active, paused, replay, setPaused, resume]);
  return supported;
}
