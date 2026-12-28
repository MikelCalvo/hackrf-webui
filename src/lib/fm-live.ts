import { apiFetch } from "@/lib/api-client";
import { formatRadioSessionAudioUrl } from "@/lib/narrowband";

/**
 * Some browsers wait for EOF when probing a never-ending MP3. Feed frames to
 * the decoder as they arrive. This is a short transport queue, not the replay
 * buffer. Pull only after updateend so a slow decoder cannot pile up appends.
 */
export function attachFmStream(player: HTMLAudioElement, sessionId: string, onFailure: () => void) {
  const native = () => { player.src = formatRadioSessionAudioUrl(sessionId); };
  if (!window.MediaSource?.isTypeSupported?.("audio/mpeg")) {
    native();
    return;
  }
  const media = new MediaSource();
  const url = URL.createObjectURL(media);
  const controller = new AbortController();
  const { signal } = controller;
  function dispose() {
    controller.abort();
    URL.revokeObjectURL(url);
  }
  function fallback() {
    if (signal.aborted) return;
    dispose();
    native();
    void player.play().catch(onFailure);
  }
  media.addEventListener("sourceopen", async () => {
    try {
      const buffer = media.addSourceBuffer("audio/mpeg");
      buffer.addEventListener("error", fallback, { signal });
      const response = await apiFetch(`/api/radio/sessions/${encodeURIComponent(sessionId)}/audio`, {
        signal, cache: "no-store",
      });
      if (!response.ok || !response.body) throw new Error("No audio");
      const reader = response.body.getReader();
      const pump = async () => {
        if (signal.aborted || media.readyState !== "open" || buffer.updating) return;
        try {
          if (buffer.buffered.length && player.currentTime - buffer.buffered.start(0) > 10) {
            buffer.remove(0, player.currentTime - 3);
            return;
          }
          const { value, done } = await reader.read();
          if (signal.aborted) return;
          if (done) media.endOfStream();
          else buffer.appendBuffer(value);
        } catch { fallback(); }
      };
      buffer.addEventListener("updateend", pump, { signal });
      void pump();
    } catch { fallback(); }
  }, { once: true, signal });
  player.src = url;
  return dispose;
}
