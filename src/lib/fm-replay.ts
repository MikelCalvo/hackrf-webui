export const FM_REPLAY_STORAGE_KEY = "hackrf-webui.fm-replay.v1";
export const FM_REPLAY_MIN_SECONDS = 30;
export const FM_REPLAY_MAX_SECONDS = 300;
export const FM_REPLAY_DEFAULT_SECONDS = 120;
export const FM_REPLAY_OPTIONS = [
  { seconds: 30, label: "30 s" },
  { seconds: 60, label: "1 min" },
  { seconds: 120, label: "2 min" },
  { seconds: 300, label: "5 min" },
] as const;

export type ReplayStatus = {
  /** Total frames recorded since the last reset. Frame numbers are absolute. */
  written: number;
  /** Frames between the listener and the newest audio. */
  behind: number;
  available: number;
  capacity: number;
  paused: boolean;
  live: boolean;
};

export function parseReplayPreference(raw: string | null): number {
  if (!raw) return FM_REPLAY_DEFAULT_SECONDS;
  try {
    const seconds = (JSON.parse(raw) as { seconds?: unknown } | null)?.seconds;
    if (typeof seconds !== "number" || !Number.isFinite(seconds)) return FM_REPLAY_DEFAULT_SECONDS;
    return Math.max(FM_REPLAY_MIN_SECONDS, Math.min(FM_REPLAY_MAX_SECONDS, Math.round(seconds)));
  } catch {
    return FM_REPLAY_DEFAULT_SECONDS;
  }
}

export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function formatReplayOffset(secondsBehind: number): string {
  return secondsBehind < 0.5 ? "LIVE" : `−${formatClock(secondsBehind)}`;
}

export function clipFileName(freqMhz: number, startedAt: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = `${startedAt.getFullYear()}${pad(startedAt.getMonth() + 1)}${pad(startedAt.getDate())}`;
  const time = `${pad(startedAt.getHours())}${pad(startedAt.getMinutes())}${pad(startedAt.getSeconds())}`;
  return `fm-${freqMhz.toFixed(3)}MHz-${day}-${time}.wav`;
}

export function encodeWavPcm16(chunks: Int16Array[], sampleRate: number): ArrayBuffer {
  const samples = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const dataBytes = samples * 2;
  const wav = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(wav);
  const tag = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index));
  };
  tag(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, dataBytes, true);
  let offset = 44;
  for (const chunk of chunks) {
    for (let index = 0; index < chunk.length; index += 1, offset += 2) view.setInt16(offset, chunk[index], true);
  }
  return wav;
}
