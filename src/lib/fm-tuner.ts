import { parseFrequencyMhz } from "@/lib/frequency-input";

export const FM_LOW = 64_000_000;
export const FM_HIGH = 108_000_000;
export const DIAL_RADIUS = 1_000_000;

export function dialHz(text: string): number | null {
  const hz = Math.round(parseFrequencyMhz(text) * 1e6);
  return hz >= FM_LOW && hz <= FM_HIGH ? hz : null;
}
export function dialText(hz: number) {
  return (hz / 1e6).toFixed(6).replace(/(\.\d\d\d*?)0+$/, "$1");
}
export function dialMove(hz: number, step: number, ticks: number) {
  return Math.min(FM_HIGH, Math.max(FM_LOW, hz + Math.round(ticks) * step));
}
export function dialMarks(hz: number, stations: { freqMhz: number }[], favorites: number[]) {
  const marks = new Map<number, boolean>();
  for (const station of stations) {
    const freq = Math.round(station.freqMhz * 1e6);
    if (Math.abs(freq - hz) <= DIAL_RADIUS) marks.set(freq, false);
  }
  for (const freq of favorites) if (Math.abs(freq - hz) <= DIAL_RADIUS) marks.set(freq, true);
  return Array.from(marks, ([hz, favorite]) => ({ hz, favorite }));
}
