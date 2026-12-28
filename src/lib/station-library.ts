import type { PaletteEntry, PaletteTuneAction } from "@/lib/command-palette";
import type { RadioSessionSnapshot } from "@/lib/radio-session";

export const STATION_MODULES = ["fm", "pmr", "airband", "maritime"] as const;
export const STATION_COLORS = ["none", "cyan", "green", "amber", "violet", "rose"] as const;
export const LIBRARY_FILE_MAX_BYTES = 1024 * 1024;
export type LibraryModule = typeof STATION_MODULES[number];
export type LibraryColor = typeof STATION_COLORS[number];
export type StationKey = { module: LibraryModule; freqHz: number };
export type LibraryStation = StationKey & { sourceId: string; label: string; bandId: string | null; channelNumber: number | null };
export type StationFolder = { id: string; name: string };
export type FavoriteDetails = { folderId: string | null; notes: string; color: LibraryColor };
export type FavoriteStation = LibraryStation & FavoriteDetails;
export type RecentStation = LibraryStation & { tunedAtMs: number };
export type StationLibrary = { folders: StationFolder[]; favorites: FavoriteStation[]; recents: RecentStation[] };
export type StationLibraryFile = Pick<StationLibrary, "folders" | "favorites"> & { version: 1 };
export type LibraryOperation =
  | { op: "add"; station: LibraryStation }
  | ({ op: "remove" } & StationKey)
  | ({ op: "edit" } & StationKey & FavoriteDetails)
  | { op: "create-folder"; name: string }
  | { op: "rename-folder"; id: string; name: string }
  | { op: "delete-folder"; id: string }
  | { op: "move"; station: StationKey; target: StationKey; after: boolean }
  | { op: "import"; data: unknown };
export type LibraryMutationResult = StationLibrary & { imported?: { folders: number; favorites: number } };

export function stationKey(station: StationKey) {
  return `${station.module}:${station.freqHz}`;
}

export function stationFromTune(action: PaletteTuneAction): LibraryStation {
  if (action.kind === "fm") {
    const { id, name, freqMhz } = action.station;
    return { module: "fm", freqHz: Math.round(freqMhz * 1e6), sourceId: id, label: name, bandId: null, channelNumber: null };
  }
  const { id, label, freqMhz, bandId, number } = action.channel;
  return { module: action.module, freqHz: Math.round(freqMhz * 1e6), sourceId: id, label, bandId, channelNumber: number };
}

export function stationToTune(station: LibraryStation): PaletteTuneAction {
  const { module, freqHz, sourceId, label, bandId, channelNumber } = station;
  const freqMhz = freqHz / 1e6;
  return module === "fm" ? { kind: "fm", station: { id: sourceId, name: label, freqMhz } }
    : { kind: "channel", module, channel: { id: sourceId, label, freqMhz, bandId: bandId!, number: channelNumber! } };
}

export function stationFromReceiver(session: RadioSessionSnapshot | null): LibraryStation | null {
  if (session?.kind === "fm" && session.state === "active" && session.streamId && !session.pendingStation
    && session.activeStation && !session.activeStation.id.startsWith("seek:")) {
    return stationFromTune({ kind: "fm", station: session.activeStation });
  }
  if (session?.kind === "narrowband" && session.streamId && !session.pendingChannel && session.activeChannel &&
    (session.state === "locked" || session.state === "active" || (session.mode === "manual" && session.state === "monitoring"))) {
    return stationFromTune({ kind: "channel", module: session.module, channel: session.activeChannel });
  }
  return null;
}

export function libraryPaletteEntry(station: LibraryStation, category: "Favorite" | "Recent", keywords = ""): PaletteEntry {
  const freqMhz = station.freqHz / 1e6;
  return { id: `${category}:${stationKey(station)}`, label: station.label, detail: `${freqMhz} MHz · ${station.module.toUpperCase()} · ${category}`,
    keywords, freqMhz, action: stationToTune(station) };
}
