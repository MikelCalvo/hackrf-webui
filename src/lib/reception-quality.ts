import type { AudioControls } from "@/lib/radio";
import type { FmSessionSnapshot } from "@/lib/radio-session";
import type { SignalLevelTelemetry, SpectrumFeedSnapshot, SpectrumFrame } from "@/lib/types";

export type GainProfile = AudioControls & { name: string };
export function validGainProfile(value: unknown): value is GainProfile {
  if (!value || typeof value !== "object") return false;
  const { name, lna, vga, audioGain } = value as GainProfile;
  return typeof name === "string" && !!name.trim() && name.length <= 40
    && Number.isInteger(lna) && lna >= 0 && lna <= 40 && lna % 8 === 0
    && Number.isInteger(vga) && vga >= 0 && vga <= 62 && vga % 2 === 0
    && Number.isFinite(audioGain) && audioGain >= .2 && audioGain <= 8;
}

function fresh(at: string, now: number) {
  const age = now - Date.parse(at);
  return age >= 0 && age <= 1500;
}

function validFrame(frame: SpectrumFrame | null, hz: number, now: number): frame is SpectrumFrame {
  return !!frame && frame.centerFreqHz === hz && fresh(frame.updatedAt, now)
    && frame.bins.length >= 64 && Number.isFinite(frame.spanHz) && frame.spanHz >= 1_600_000
    && frame.bins.every((v) => v >= 0 && v <= 1);
}

// The native WFM DFT is scaled relative to *this frame's* strongest bin,
// not to dBm. Never use display-smoothed or auto-contrasted canvas values.
function spectrum(frame: SpectrumFrame | null, hz: number, now: number) {
  if (!validFrame(frame, hz, now)) return null;
  const width = frame.spanHz / frame.bins.length;
  const bins = frame.bins.map((v, i) => ({ offset: (i - frame.bins.length / 2) * width, db: (v - 1) * 72 }));
  // Mask LO feedthrough from the +250 kHz WFM tuning offset.
  const usable = bins.filter(({ offset }) => Math.abs(offset - 250_000) > width * 1.5);
  const refs = usable.filter(({ offset }) => Math.abs(offset) >= 150_000).map(({ db }) => db).sort((a,b) => a - b);
  const median = refs[Math.floor(refs.length / 2)];
  return { bins: usable, noiseDb: median > -72 ? median : null };
}

export function estimateFmQuality(frame: SpectrumFrame | null, level: SignalLevelTelemetry | null, hz: number, now: number) {
  if (frame && frame.centerFreqHz !== hz) return null;
  const view = spectrum(frame, hz, now);
  const live = level && fresh(level.updatedAt, now) ? level : null;
  if (!view && !live) return null;
  const levelDbfs = live && Number.isFinite(live.rf) && live.rf > 0 ? 20 * Math.log10(live.rf / 128) : null;
  const clipRate = live?.samples && live.samples > 0 && live.clipped !== undefined && live.clipped >= 0 && live.clipped <= live.samples
    ? live.clipped / live.samples : null;
  const noiseDb = view?.noiseDb ?? null;
  let snrDb: number | null = null;
  if (view && noiseDb !== null) {
    const channel = view.bins.filter(({ offset }) => Math.abs(offset) <= 90_000);
    // Compare power over the same bandwidth; subtract the noise contribution.
    const ratio = channel.reduce((sum, bin) => sum + 10 ** ((bin.db - noiseDb) / 10), 0) / channel.length - 1;
    if (ratio > 1 && Number.isFinite(ratio)) snrDb = 10 * Math.log10(ratio);
  }
  return { levelDbfs, noiseDb, snrDb, clipRate };
}

export type FmQuality = NonNullable<ReturnType<typeof estimateFmQuality>>;

export type FmReception = { streamId: string; quality: FmQuality; feed: SpectrumFeedSnapshot | null };

// One confirmed snapshot drives both the meter and the plot. A live RF
// level can outlast the last valid frame; never keep drawing that frame.
export function fmReception(session: Pick<FmSessionSnapshot,
  "state" | "streamId" | "activeStation" | "pendingStation" | "seeking" | "updatedAt" | "spectrum" | "telemetry"
> | null): FmReception | null {
  if (!session?.activeStation || !session.streamId || session.state !== "active" || session.pendingStation || session.seeking) return null;
  const { activeStation, streamId, spectrum: frame, telemetry } = session;
  const freqHz = Math.round(activeStation.freqMhz * 1e6);
  const now = Date.parse(session.updatedAt);
  const quality = estimateFmQuality(frame, telemetry, freqHz, now);
  if (!quality) return null;
  const feed: SpectrumFeedSnapshot | null = validFrame(frame, freqHz, now) ? {
    frame, owner: "audio", state: "ready", message: "FM spectrum from the active receiver.",
    stream: { demodMode: "wfm", freqHz, label: activeStation.name, phase: "running" },
  } : null;
  return { streamId, quality, feed };
}

// Inspect the inner part of each window, well away from its roll-off. The
// positive edge is limited by the receiver's +250 kHz offset on the RF side.
export const FM_SCAN_CENTERS = Array.from({ length: 21 }, (_, i) => Math.min(107_500_000, 88_000_000 + i * 1_000_000));

function peaks(frames: SpectrumFrame[], hz: number, now: number, raster: number | "tuned") {
  const votes = new Map<number, number>();
  const times = new Set<string>();
  for (const frame of frames) {
    if (times.has(frame.updatedAt)) continue;
    times.add(frame.updatedAt);
    const view = spectrum(frame, hz, now);
    if (!view || view.noiseDb === null) continue;
    const noise = view.noiseDb;
    const seen = new Set<number>();
    for (let i = 1; i < view.bins.length - 1; i++) {
      const { offset, db } = view.bins[i];
      if (Math.abs(offset) > 800_000 || db < noise + 12 || db < view.bins[i - 1].db || db < view.bins[i + 1].db) continue;
      const band = view.bins.filter((v) => Math.abs(v.offset - offset) <= 90_000 && v.db > noise + 8);
      if (band.length < 3) continue;
      const center = band.reduce((sum, v) => sum + v.offset * (v.db - noise), 0) / band.reduce((sum,v) => sum + v.db - noise, 0);
      // A sweep nominates a channel; listening verifies the actual dial
      // frequency. Never round both sides of that comparison onto the grid.
      if (raster === "tuned") {
        if (Math.abs(center) < 25_000) seen.add(hz);
        continue;
      }
      const target = Math.round((hz + center) / raster) * raster;
      if (target >= 64_000_000 && target <= 108_000_000) seen.add(target);
    }
    for (const target of seen) votes.set(target, (votes.get(target) ?? 0) + 1);
  }
  return [...votes.keys()].filter((f) => votes.get(f)! >= 2).sort((a, b) => a - b);
}

/** Find the first persistent FM-width lobe in the requested direction. */
export function findFmSignal(frames: SpectrumFrame[], hz: number, direction: 1 | -1, now: number, origin = hz): number | null {
  const options = peaks(frames, hz, now, 50_000).filter((f) => (f - origin) * direction >= 150_000);
  return (direction === 1 ? options[0] : options.at(-1)) ?? null;
}

export function hasCenteredFmSignal(frames: SpectrumFrame[], hz: number, now: number): boolean {
  return hz >= 64_000_000 && hz <= 108_000_000 && peaks(frames, hz, now, "tuned").includes(hz);
}

// A sweep hit is only a candidate. Revisit it on center before saving it.
export function fmCandidates(frames: SpectrumFrame[], hz: number, now: number): number[] {
  return peaks(frames, hz, now, 100_000).filter((f) => f >= 87_500_000 && Math.abs(f - hz) <= 550_000);
}
