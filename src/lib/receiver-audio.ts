import type { RadioSessionModule } from "./radio-session";

export const LISTENING_PREFS_KEY = "hackrf-webui.receiver-audio.v1";
export const AUDIO_CLAIM_KEY = "hackrf-webui.receiver-output.v1";
const modules = ["fm", "pmr", "airband", "maritime", "morse"] as const;
export type Equalizer = "flat" | "voice" | "music";
export type ListeningPreference = { volume: number; muted: boolean; eq: Equalizer };
export type ListeningPreferences = Partial<Record<RadioSessionModule, ListeningPreference>>;
const defaults: ListeningPreference = { volume: 1, muted: false, eq: "flat" };

export function listeningPreference(prefs: ListeningPreferences, module?: RadioSessionModule): ListeningPreference {
  return (module && prefs[module]) || defaults;
}

export function parseListeningPreferences(raw: string | null): ListeningPreferences {
  try {
    const stored = JSON.parse(raw ?? "null");
    const prefs: ListeningPreferences = {};
    for (const id of modules) {
      const value = stored?.[id];
      if (!value || typeof value !== "object") continue;
      prefs[id] = {
        volume: typeof value.volume === "number" && value.volume >= 0 && value.volume <= 1 ? value.volume : defaults.volume,
        muted: value.muted === true,
        eq: value.eq === "voice" || value.eq === "music" ? value.eq : defaults.eq,
      };
    }
    return prefs;
  } catch { return {}; }
}

export function listeningOutput(volume: number, muted: boolean, ducked: boolean, ownsOutput: boolean) {
  return { volume: ducked ? volume * 0.25 : volume, muted: muted || !ownsOutput };
}

export type AudioClaim = { tab: string; sequence: number; released?: true };

export function parseAudioClaim(raw: unknown): AudioClaim | null {
  try {
    const claim = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (typeof claim?.tab === "string" && claim.tab && Number.isSafeInteger(claim.sequence) && claim.sequence > 0) {
      return { tab: claim.tab, sequence: claim.sequence, ...(claim.released === true && { released: true }) };
    }
  } catch { /* No usable coordination state. */ }
  return null;
}

export function updateAudioClaim(current: AudioClaim | null, incoming: AudioClaim): AudioClaim {
  if (!current || incoming.sequence > current.sequence) return incoming;
  if (incoming.sequence < current.sequence || incoming.tab < current.tab) return current;
  if (incoming.tab > current.tab || incoming.released) return incoming;
  return current;
}

/** This stage receives playback only, never the input to the FM ring. */
export function createListeningOutput(context: AudioContext) {
  const low = context.createBiquadFilter();
  low.type = "lowshelf";
  low.frequency.value = 240;
  const mid = context.createBiquadFilter();
  mid.type = "peaking";
  mid.frequency.value = 1700;
  mid.Q.value = 0.8;
  const high = context.createBiquadFilter();
  high.type = "highshelf";
  high.frequency.value = 3700;
  const gain = context.createGain();
  low.connect(mid).connect(high).connect(gain).connect(context.destination);
  return {
    input: low,
    apply(level: number, profile: Equalizer) {
      // Make room for the small boosts without clipping full-scale input.
      const [bass, presence, treble, headroom] = profile === "voice" ? [-9, 3, -6, 3]
        : profile === "music" ? [3, -1, 2, 4] : [0, 0, 0, 0];
      low.gain.value = bass;
      mid.gain.value = presence;
      high.gain.value = treble;
      gain.gain.value = level * 10 ** (-headroom / 20);
    },
  };
}
