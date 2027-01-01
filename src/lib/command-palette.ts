import { fmSite } from "./fm-site";
import { AIRBAND_CHANNELS } from "@/data/airband-channels";
import { MARITIME_CHANNELS } from "@/data/maritime-channels";
import { PMR_BANDS, PMR_CHANNELS } from "@/data/pmr-channels";
import { parseFrequencyMhz } from "@/lib/frequency-input";
import { APP_MODULES } from "@/lib/modules";
import { toRadioSessionChannels } from "@/lib/narrowband";
import type { AudioControls, RadioChannel } from "@/lib/radio";
import type { CreateRadioSessionRequest, RadioSessionFmStation } from "@/lib/radio-session";
import { SCANNER_POST_HIT_HOLD_DEFAULT_SECONDS } from "@/lib/signal-activity";
import type { ResolvedAppLocation } from "@/lib/types";

export const FM_PRESETS_STORAGE_KEY = "hackrf-webui.custom-stations.v1";
export const PALETTE_QUERY_MAX = 96;
export const PALETTE_RESULT_LIMIT = 12;
export const DEFAULT_PALETTE_CONTROLS: AudioControls = { lna: 24, vga: 20, audioGain: 1 };

export type PaletteChannelModule = "pmr" | "airband" | "maritime";
export type SpectrumModule = "fm" | PaletteChannelModule | "ais";
export type PaletteTuneAction = { kind: "fm"; station: RadioSessionFmStation }
  | { kind: "channel"; module: PaletteChannelModule; channel: RadioChannel };
export type PaletteAction = PaletteTuneAction
  | { kind: "navigate"; href: string }
  | { kind: "spectrum" }
  | { kind: "library" }
  | { kind: "mute"; muted: boolean }
  | { kind: "stop" };
export type PaletteEntry = {
  id: string;
  label: string;
  detail: string;
  keywords?: string;
  freqMhz?: number;
  action: PaletteAction;
};
export type PaletteSearchResponse = {
  stations: Array<RadioSessionFmStation & { city: string; country: string }>;
  captures: Array<{ id: string; module: string; label: string; freqMhz: number | null }>;
};

export function parsePaletteFmFrequency(query: string): number | null {
  const freq = parseFrequencyMhz(query.replace(/\s*mhz\s*$/i, ""));
  return freq >= 64 && freq <= 108 ? freq : null;
}

export function capturePaletteHref(id: string): string {
  return `/sigint?${new URLSearchParams({ capture: id })}`;
}

export function normalizePaletteText(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function scorePaletteText(label: string, searchText: string, needle: string, tokens: string[]): number {
  if (label === needle) return 4;
  if (label.startsWith(needle)) return 3;
  if (!tokens.every((token) => searchText.includes(token))) return 0;
  return label.includes(needle) ? 2 : 1;
}

export function matchPaletteEntries(entries: PaletteEntry[], query: string, limit = PALETTE_RESULT_LIMIT): PaletteEntry[] {
  const needle = normalizePaletteText(query);
  if (!needle) return entries.slice(0, limit);
  const tokens = needle.split(" ");
  const exactFrequency = parseFrequencyMhz(query.replace(/\s*mhz\s*$/i, ""));
  return entries.flatMap((entry) => {
    const label = normalizePaletteText(entry.label);
    const text = `${label} ${normalizePaletteText(`${entry.detail} ${entry.keywords ?? ""}`)}`;
    const score = entry.freqMhz === exactFrequency ? 5 : scorePaletteText(label, text, needle, tokens);
    // Do not match partial numeric tokens for a complete out-of-band/nonmatching frequency.
    return score && (entry.freqMhz === undefined || !Number.isFinite(exactFrequency) || score === 5) ? [{ entry, score }] : [];
  }).sort((a, b) => b.score - a.score).slice(0, limit).map(({ entry }) => entry);
}

export function getPaletteChannelEntries(): PaletteEntry[] {
  const byModule = { pmr: PMR_CHANNELS, airband: AIRBAND_CHANNELS, maritime: MARITIME_CHANNELS };
  return (Object.entries(byModule) as Array<[PaletteChannelModule, RadioChannel[]]>).flatMap(([module, channels]) => {
    const seen = new Set<string>();
    return channels.flatMap((channel): PaletteEntry[] => {
      const comparable = `${channel.label}:${channel.freqMhz}`;
      if (seen.has(comparable)) return [];
      seen.add(comparable);
      const band = module === "pmr" ? PMR_BANDS.find(({ id }) => id === channel.bandId)?.name : undefined;
      return [{
        id: `${module}:${channel.id}`, label: band ? `${band} ${channel.label}` : channel.label,
        detail: `${channel.freqMhz} MHz · ${module.toUpperCase()}`,
        keywords: `${channel.id} ${channel.notes ?? ""} ${channel.label.replace(/\bch(\d+)/gi, "ch $1")}`,
        freqMhz: channel.freqMhz, action: { kind: "channel", module, channel },
      }];
    });
  });
}

export function stationPaletteEntry(station: RadioSessionFmStation, place: string, isPreset = false): PaletteEntry {
  const { id, name, freqMhz } = station;
  return { id: `${isPreset ? "preset" : "station"}:${id}`, label: name, freqMhz,
    detail: `${freqMhz} MHz · ${isPreset ? "FM preset" : "FM catalog"}${place ? ` · ${place}` : ""}`,
    action: { kind: "fm", station: { id, name, freqMhz } } };
}

export const PALETTE_NAVIGATION: PaletteEntry[] = [
  ...APP_MODULES.map(({ id, label, band, path }) => ({ id: `open:${id}`, label: `Open ${label}`, detail: `${band} · Module`, action: { kind: "navigate" as const, href: path } })),
  ...[
    ["Settings", "/settings", "Preferences · General, Sidebar, AI, Diagnostics"],
    ["System Status", "/runtime", "Runtime diagnostics · Hardware, storage and captures"],
    ["FM coverage", "/fm/coverage", "Global catalog coverage"],
  ].map(([label, href, detail]) => ({ id: `open:${href}`, label: `Open ${label}`, detail, action: { kind: "navigate" as const, href } })),
];

export function spectrumModuleForPath(path: string): SpectrumModule {
  const target = path.slice(1);
  return target === "pmr" || target === "airband" || target === "maritime" || target === "ais" ? target : "fm";
}

type ChannelOptions = { scanMode: "sequential" | "random"; squelch: number; dwellTime: number; holdTime: number };
const moduleDefaults = {
  pmr: { squelch: 0.004, dwellTime: 3 },
  airband: { squelch: 0.012, dwellTime: 4 },
  maritime: { squelch: 0.006, dwellTime: 4 },
};

export function buildPaletteTuneRequest(
  action: PaletteTuneAction,
  controls: AudioControls,
  location: ResolvedAppLocation | null,
  options?: ChannelOptions,
): CreateRadioSessionRequest {
  if (action.kind === "fm") return { kind: "fm", module: "fm", station: action.station, controls, site: fmSite(location) };
  const settings = options ?? { ...moduleDefaults[action.module], scanMode: "sequential", holdTime: SCANNER_POST_HIT_HOLD_DEFAULT_SECONDS };
  return { kind: "narrowband", module: action.module, mode: "manual", controls,
    bandId: action.channel.bandId, channels: toRadioSessionChannels([action.channel]),
    manualChannelId: action.channel.id, location, ...settings };
}
