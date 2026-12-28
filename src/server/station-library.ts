import "server-only";

import { randomUUID } from "node:crypto";
import {
  STATION_COLORS, STATION_MODULES, stationKey,
  type FavoriteDetails, type FavoriteStation, type LibraryColor, type LibraryModule, type LibraryMutationResult,
  type LibraryStation, type RecentStation, type StationFolder, type StationKey, type StationLibrary, type StationLibraryFile,
} from "@/lib/station-library";
import { sqliteDb as db } from "@/server/db/client";

const MAX_FOLDERS = 100;
const MAX_FAVORITES = 300;
const MAX_RECENTS = 50;
const FREQUENCY_HZ: Record<LibraryModule, [number, number]> = {
  fm: [64e6, 108e6], pmr: [150e6, 480e6], airband: [118e6, 137e6], maritime: [156e6, 162_550_000],
};
const STATION_COLUMNS = "module, freq_hz AS freqHz, source_id AS sourceId, label, band_id AS bandId, channel_number AS channelNumber";
const FAVORITE_COLUMNS = `${STATION_COLUMNS}, folder_id AS folderId, notes, color`;

export class StationLibraryError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const invalid = (field: string): never => { throw new StationLibraryError(`Invalid ${field}.`); };
function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid(field);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, max: number, multiline = false): string {
  if (typeof value !== "string" || value.length > max) return invalid(field);
  const cleaned = value.trim();
  // Notes can span lines; keep identifiers and display labels single-line.
  const control = multiline ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u : /[\p{Cc}]/u;
  if ((!multiline && !cleaned) || control.test(cleaned)) return invalid(field);
  return cleaned;
}

function readKey(obj: Record<string, unknown>): StationKey {
  const receiverModule = obj.module as LibraryModule;
  if (!STATION_MODULES.includes(receiverModule)) return invalid("station module");
  const [min, max] = FREQUENCY_HZ[receiverModule];
  const freqHz = obj.freqHz;
  if (typeof freqHz !== "number" || !Number.isInteger(freqHz) || freqHz < min || freqHz > max) return invalid("station frequency (integer Hz)");
  return { module: receiverModule, freqHz };
}

function readStation(value: unknown): LibraryStation {
  const obj = record(value, "station");
  const key = readKey(obj);
  const sourceId = text(obj.sourceId, "station source ID", 128);
  const label = text(obj.label, "station label", 160);
  if (key.module === "fm") {
    if (sourceId.startsWith("seek:") || obj.bandId !== null || obj.channelNumber !== null) return invalid("FM station identity");
    return { ...key, sourceId, label, bandId: null, channelNumber: null };
  }
  const bandId = text(obj.bandId, "station band", 128);
  const channelNumber = obj.channelNumber;
  if (typeof channelNumber !== "number" || !Number.isInteger(channelNumber) || channelNumber < 0 || channelNumber > 10_000) {
    return invalid("channel number");
  }
  return { ...key, sourceId, label, bandId, channelNumber };
}

function readDetails(obj: Record<string, unknown>): FavoriteDetails {
  const color = obj.color as LibraryColor;
  if (!STATION_COLORS.includes(color)) return invalid("favorite color");
  return { folderId: obj.folderId === null ? null : text(obj.folderId, "folder ID", 80), notes: text(obj.notes, "favorite notes", 512, true), color };
}

const folderNameKey = (name: string) => name.normalize("NFKC").toLowerCase();
function readImport(value: unknown): StationLibraryFile {
  const file = record(value, "station library file");
  if (file.version !== 1 || !Array.isArray(file.folders) || file.folders.length > MAX_FOLDERS ||
    !Array.isArray(file.favorites) || file.favorites.length > MAX_FAVORITES) return invalid("station library file format or size");
  const ids = new Set<string>();
  const names = new Set<string>();
  const folders = file.folders.map((value) => {
    const obj = record(value, "folder");
    const id = text(obj.id, "folder ID", 80);
    const name = text(obj.name, "folder name", 80);
    const nameKey = folderNameKey(name);
    if (ids.has(id) || names.has(nameKey)) return invalid("duplicate folder");
    ids.add(id);
    names.add(nameKey);
    return { id, name };
  });
  const favorites = file.favorites.map((value) => {
    const info = readDetails(record(value, "favorite"));
    if (info.folderId !== null && !ids.has(info.folderId)) return invalid("favorite folder reference");
    return { ...readStation(value), ...info };
  });
  return { version: 1, folders, favorites };
}

function getFavorites() {
  return db.prepare(`SELECT ${FAVORITE_COLUMNS} FROM station_favorites ORDER BY position, module, freq_hz`).all() as FavoriteStation[];
}
function getFolders() {
  return db.prepare("SELECT id, name FROM station_folders ORDER BY name_key, id").all() as StationFolder[];
}
export function readLibrary(): StationLibrary {
  return db.transaction(() => ({ folders: getFolders(), favorites: getFavorites(), recents: db.prepare(
    `SELECT ${STATION_COLUMNS}, tuned_at_ms AS tunedAtMs FROM station_recents ORDER BY sequence DESC LIMIT ?`,
  ).all(MAX_RECENTS) as RecentStation[] }))();
}
export function exportLibrary(): StationLibraryFile {
  return db.transaction(() => ({ version: 1 as const, folders: getFolders(), favorites: getFavorites() }))();
}

function requireFolder(id: string | null) {
  if (id !== null && !db.prepare("SELECT 1 FROM station_folders WHERE id = ?").get(id)) throw new StationLibraryError("Folder no longer exists.", 404);
}
function appendFavorite(station: FavoriteStation): number {
  requireFolder(station.folderId);
  if (db.prepare("SELECT 1 FROM station_favorites WHERE module = ? AND freq_hz = ?").get(station.module, station.freqHz)) return 0;
  const { count } = db.prepare("SELECT COUNT(*) AS count FROM station_favorites").get() as { count: number };
  if (count >= MAX_FAVORITES) throw new StationLibraryError(`The library can hold up to ${MAX_FAVORITES} favorites.`, 409);
  return db.prepare(`INSERT INTO station_favorites
    (module, freq_hz, source_id, label, band_id, channel_number, folder_id, notes, color, position)
    VALUES (@module, @freqHz, @sourceId, @label, @bandId, @channelNumber, @folderId, @notes, @color,
      (SELECT COALESCE(MAX(position), -1) + 1 FROM station_favorites))`).run(station).changes;
}
function insertFolder(folder: StationFolder) {
  const { count } = db.prepare("SELECT COUNT(*) AS count FROM station_folders").get() as { count: number };
  if (count >= MAX_FOLDERS) throw new StationLibraryError(`The library can hold up to ${MAX_FOLDERS} folders.`, 409);
  db.prepare("INSERT INTO station_folders (id, name, name_key) VALUES (?, ?, ?)").run(folder.id, folder.name, folderNameKey(folder.name));
}
function mergeLibrary(file: StationLibraryFile) {
  const ids = new Map<string, string>();
  let folders = 0;
  let favorites = 0;
  for (const folder of file.folders) {
    const sameName = db.prepare("SELECT id FROM station_folders WHERE name_key = ?").get(folderNameKey(folder.name)) as { id: string } | undefined;
    if (sameName) { ids.set(folder.id, sameName.id); continue; }
    const id = db.prepare("SELECT 1 FROM station_folders WHERE id = ?").get(folder.id) ? randomUUID() : folder.id;
    insertFolder({ id, name: folder.name });
    ids.set(folder.id, id);
    folders++;
  }
  for (const favorite of file.favorites) {
    favorites += appendFavorite({ ...favorite, folderId: favorite.folderId === null ? null : ids.get(favorite.folderId)! });
  }
  return { folders, favorites };
}
function moveFavorite(station: StationKey, target: StationKey, after: boolean) {
  const items = getFavorites();
  const index = items.findIndex((entry) => stationKey(entry) === stationKey(station));
  const at = items.findIndex((entry) => stationKey(entry) === stationKey(target));
  if (index < 0 || at < 0 || items[index].folderId !== items[at].folderId) throw new StationLibraryError("Favorites changed. Try reordering again.", 409);
  if (index === at) return;
  const [moved] = items.splice(index, 1);
  const insertion = at - Number(index < at) + Number(after);
  items.splice(insertion, 0, moved);
  const set = db.prepare("UPDATE station_favorites SET position = ? WHERE module = ? AND freq_hz = ?");
  items.forEach((item, position) => set.run(position, item.module, item.freqHz));
}

export function mutateLibrary(value: unknown): LibraryMutationResult {
  const input = record(value, "library operation");
  const file = input.op === "import" ? readImport(input.data) : null;
  return db.transaction(() => {
    let imported: LibraryMutationResult["imported"];
    switch (input.op) {
      case "import": imported = mergeLibrary(file!); break;
      case "add": appendFavorite({ ...readStation(input.station), folderId: null, notes: "", color: "none" }); break;
      case "remove": {
        const { module, freqHz } = readKey(input);
        db.prepare("DELETE FROM station_favorites WHERE module = ? AND freq_hz = ?").run(module, freqHz);
        break;
      }
      case "edit": {
        const key = readKey(input);
        const details = readDetails(input);
        requireFolder(details.folderId);
        const result = db.prepare(`UPDATE station_favorites SET folder_id = @folderId, notes = @notes, color = @color,
          position = CASE WHEN folder_id IS @folderId THEN position ELSE (SELECT MAX(position) + 1 FROM station_favorites) END
          WHERE module = @module AND freq_hz = @freqHz`).run({ ...key, ...details });
        if (!result.changes) throw new StationLibraryError("Favorite no longer exists.", 404);
        break;
      }
      case "create-folder": case "rename-folder": {
        const name = text(input.name, "folder name", 80);
        const id = input.op === "rename-folder" ? text(input.id, "folder ID", 80) : randomUUID();
        if (db.prepare("SELECT 1 FROM station_folders WHERE name_key = ? AND id <> ?").get(folderNameKey(name), id)) {
          throw new StationLibraryError("A folder with that name already exists.", 409);
        }
        if (input.op === "create-folder") insertFolder({ id, name });
        else {
          requireFolder(id);
          db.prepare("UPDATE station_folders SET name = ?, name_key = ? WHERE id = ?").run(name, folderNameKey(name), id);
        }
        break;
      }
      case "delete-folder": db.prepare("DELETE FROM station_folders WHERE id = ?").run(text(input.id, "folder ID", 80)); break;
      case "move":
        if (typeof input.after !== "boolean") return invalid("move direction");
        moveFavorite(readKey(record(input.station, "source station")), readKey(record(input.target, "target station")), input.after);
        break;
      default: return invalid("library operation");
    }
    return { ...readLibrary(), ...(imported ? { imported } : {}) };
  }).immediate();
}

const remember = db.transaction((station: LibraryStation) => {
  db.prepare("DELETE FROM station_recents WHERE module = ? AND freq_hz = ?").run(station.module, station.freqHz);
  db.prepare(`INSERT INTO station_recents (module, freq_hz, source_id, label, band_id, channel_number, tuned_at_ms)
    VALUES (@module, @freqHz, @sourceId, @label, @bandId, @channelNumber, @tunedAtMs)`).run({ ...station, tunedAtMs: Date.now() });
  db.prepare("DELETE FROM station_recents WHERE sequence < (SELECT sequence FROM station_recents ORDER BY sequence DESC LIMIT 1 OFFSET ?)").run(MAX_RECENTS - 1);
});

// Called only by successful managed tuning transitions, never by HTTP readers or telemetry.
export function recordConfirmedStation(station: LibraryStation) {
  if (station.module === "fm" && station.sourceId.startsWith("seek:")) return;
  try { remember.immediate(readStation(station)); }
  catch (error) { console.error("[station library] Could not record confirmed tune", error); }
}
