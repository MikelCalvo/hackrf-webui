"use client";

import { useEffect, useRef, useState } from "react";

import { useCapturePlayback } from "@/components/receiver-audio-focus";

import { apiFetch } from "@/lib/api-client";

export type CaptureMediaFile = {
  url: string;
};

type AuthenticatedCaptureAudioProps = {
  className?: string;
  file: CaptureMediaFile;
  preload?: "none" | "metadata" | "auto";
};

export function AuthenticatedCaptureAudio({ className, file, preload = "metadata" }: AuthenticatedCaptureAudioProps) {
  const track = useCapturePlayback();
  const clip = useRef(Symbol("capture playback"));
  const player = useRef<HTMLAudioElement>(null);
  const [loaded, setLoaded] = useState<{ file: string; url: string } | null>(null);
  const [failedFile, setFailedFile] = useState<string | null>(null);
  const sourceUrl = loaded?.file === file.url ? loaded.url : null;
  useEffect(() => {
    const audio = player.current;
    const token = clip.current;
    return () => { audio?.pause(); track?.(token, false); };
  }, [sourceUrl, track]);
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setFailedFile(null);

    void apiFetch(file.url, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Capture download failed with HTTP ${response.status}.`);
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setLoaded({ file: file.url, url: objectUrl });
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailedFile(file.url);
      });

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file.url]);

  if (!sourceUrl) {
    return <p className="text-xs text-[var(--muted)]">{failedFile === file.url ? "Capture audio unavailable." : "Loading protected audio…"}</p>;
  }
  const quiet = () => track?.(clip.current, false);
  return <audio key={sourceUrl} ref={player} className={className} controls preload={preload} src={sourceUrl}
    onPlaying={(event) => track?.(clip.current, !event.currentTarget.muted && event.currentTarget.volume > 0)}
    onVolumeChange={(event) => {
      const audio = event.currentTarget;
      track?.(clip.current, !audio.muted && audio.volume > 0 && !audio.paused && !audio.ended && !audio.error && audio.readyState >= 3);
    }} onPause={quiet} onEnded={quiet} onError={quiet} onEmptied={quiet} onWaiting={quiet} />;
}

type CaptureFileButtonProps = {
  children: string;
  className?: string;
  file: CaptureMediaFile;
};

export function CaptureFileButton({ children, className, file }: CaptureFileButtonProps) {
  const [downloading, setDownloading] = useState(false);

  const download = async () => {
    if (downloading) {
      return;
    }
    setDownloading(true);
    try {
      const response = await apiFetch(file.url);
      if (!response.ok) {
        throw new Error(`Capture download failed with HTTP ${response.status}.`);
      }
      const objectUrl = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = "";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
    } catch {
      // Keep the control usable if a protected capture cannot be retrieved.
    } finally {
      setDownloading(false);
    }
  };

  return (
    <button className={className} disabled={downloading} onClick={() => void download()} type="button">
      {downloading ? "Preparing…" : children}
    </button>
  );
}
