"use client";

import { useEffect, useState } from "react";

export function useReceiverMediaSession(title: string, active: boolean,
  paused: boolean, setPaused: (paused: boolean) => void, resume: () => void) {
  const [supported, setSupported] = useState(false);
  useEffect(() => {
    const media = navigator.mediaSession;
    if (!media || !window.MediaMetadata) return;
    if (!active) {
      setSupported(typeof media.setActionHandler === "function");
      return;
    }
    const actions = [
      ["play", resume], ["pause", () => setPaused(true)], ["stop", () => setPaused(true)],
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
  }, [active, setPaused, resume]);
  useEffect(() => {
    if (active && navigator.mediaSession && window.MediaMetadata) {
      navigator.mediaSession.metadata = new MediaMetadata({ title, artist: "HackRF WebUI" });
    }
  }, [active, title, setPaused, resume]);
  useEffect(() => {
    if (active && navigator.mediaSession) navigator.mediaSession.playbackState = paused ? "paused" : "playing";
  }, [active, paused, setPaused, resume]);
  return supported;
}
