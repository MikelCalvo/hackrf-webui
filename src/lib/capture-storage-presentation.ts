export const GIB = 1024 ** 3;
export const DEFAULT_THRESHOLD_GIB = 5;
export const MAX_THRESHOLD_GIB = 10_000;

const WAV_BYTES_PER_SECOND = 50_000 * 1 * 2;
const IQ_BYTES_PER_SECOND = 2_000_000 * 2;

export function recordingHours(freeBytes: number | null) {
  if (freeBytes == null || !Number.isFinite(freeBytes) || freeBytes < 0) return null;
  return {
    wav: freeBytes / (WAV_BYTES_PER_SECOND * 3600),
    wavIq: freeBytes / ((WAV_BYTES_PER_SECOND + IQ_BYTES_PER_SECOND) * 3600),
  };
}

export function parseStorageThreshold(input: string | null): number | null {
  if (input == null || !/^\d+(?:\.\d+)?$/.test(input)) return null;
  const value = Number(input);
  return Number.isFinite(value) && value <= MAX_THRESHOLD_GIB ? value : null;
}
