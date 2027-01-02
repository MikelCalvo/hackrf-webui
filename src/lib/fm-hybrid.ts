import type { FmRds } from "@/lib/fm-rds";
import type { FmIdentity, FmReceptionRecord, FmSite } from "@/lib/fm-survey";
import type { FmSessionSnapshot } from "@/lib/radio-session";
import type { FavoriteStation } from "@/lib/station-library";
import type { AppLocationCatalogScope, FmStation } from "@/lib/types";

export const FM_HYBRID_FILTERS = {
  all: "All",
  received: "Received",
  rds: "RDS",
  favorites: "Favorites",
  discovered: "Discovered",
  mismatch: "Possible mismatch",
} as const;
export type FmHybridFilter = keyof typeof FM_HYBRID_FILTERS;
export type FmHybridOrigin = "catalog" | "preset" | "manual" | "discovered" | "favorite";
export type FmHybridRow = {
  station: FmStation;
  origin: FmHybridOrigin;
  reception: FmReceptionRecord | null;
  favorite: boolean;
  /** Reception at this site links to this entry, even when none is saved yet. */
  inSite: boolean;
};
type FmHybridModel = { rows: FmHybridRow[]; favoriteRows: FmHybridRow[] };
type Scope = Pick<AppLocationCatalogScope, "cityId" | "cityName" | "countryId">;

export function fmStationHz(station: Pick<FmStation, "freqMhz">): number {
  return Math.round(station.freqMhz * 1e6);
}

function originOf(station: FmStation): FmHybridOrigin {
  if (station.id.startsWith("dial:")) return "manual";
  // The catalog also contains uncurated entries. They are not user presets.
  return station.id.startsWith("custom-") || station.source === "Browser local preset" ? "preset" : "catalog";
}

function belongsToSite(station: FmStation, site: FmSite, scope: Scope): boolean {
  const origin = originOf(station);
  if (origin === "manual") return true;
  if (scope.cityId && (site.key === `city:${scope.cityId}` || site.key.startsWith("grid:"))) {
    if (station.location.cityId === scope.cityId && station.location.countryId === scope.countryId) return true;
    // Browser presets have a generated city ID. Only accept explicit matching
    // country and city, never a station's name or a guessed transmitter location.
    return origin === "preset" && station.location.countryId === scope.countryId && !!scope.cityName &&
      station.location.cityName.trim().toLowerCase() === scope.cityName.toLowerCase();
  }
  return site.key === "local" && origin === "preset" && station.location.countryId === "custom-country-custom" &&
    station.location.cityName === "Local";
}

function frequencyRow(freqHz: number, id: string, name: string, description: string, locationLabel: string): FmStation {
  return { id, name, freqMhz: freqHz / 1e6, description, tags: [], source: "", verifiedAt: "", curated: false,
    location: { regionId: "all", regionName: "", countryId: "all", countryName: "", countryCode: "", cityId: "all", cityName: "", label: locationLabel } };
}

// A dial frequency has no transmitter location. Its selected detail can be
// outside the filtered list, but still has observations at the receiver site.
export function fmDetailRow(station: FmStation, site: FmSite, scope: Scope, records: FmReceptionRecord[]): FmHybridRow {
  const inSite = belongsToSite(station, site, scope);
  const reception = inSite ? records.find((item) => item.freqHz === fmStationHz(station)) ?? null : null;
  return { station, origin: originOf(station), reception, favorite: false, inSite };
}

export function buildFmHybridRows({ site, scope, catalog, knownStations, records, favorites, showDiscoveries }: {
  site: FmSite;
  scope: Scope;
  catalog: FmStation[];
  knownStations: FmStation[];
  records: FmReceptionRecord[];
  favorites: FavoriteStation[];
  showDiscoveries: boolean;
}): FmHybridModel {
  const fmFavorites = favorites.filter(({ module }) => module === "fm");
  const saved = new Set(fmFavorites.map(({ freqHz }) => freqHz));
  const byHz = new Map(records.map((record) => [record.freqHz, record]));
  const knownHz = new Set<number>();
  for (const station of knownStations) {
    if (originOf(station) !== "manual" && belongsToSite(station, site, scope)) {
      knownHz.add(fmStationHz(station));
    }
  }
  for (const station of catalog) {
    if (belongsToSite(station, site, scope)) knownHz.add(fmStationHz(station));
  }

  function project(station: FmStation): FmHybridRow {
    const freqHz = fmStationHz(station);
    const inSite = belongsToSite(station, site, scope);
    return { station, origin: originOf(station), favorite: saved.has(freqHz), inSite,
      reception: inSite ? byHz.get(freqHz) ?? null : null };
  }

  const rows = catalog.map(project);
  if (showDiscoveries) {
    for (const [freqHz, reception] of byHz) {
      if (knownHz.has(freqHz)) continue;
      const station = frequencyRow(freqHz, `discovered:${site.key}:${freqHz}`, `FM ${freqHz / 1e6}`,
        "Observed frequency without a local catalog entry or preset.", site.label);
      rows.push({ station, origin: "discovered", reception, favorite: saved.has(freqHz), inSite: true });
    }
  }

  const byId = new Map(rows.map((row) => [row.station.id, row]));
  const knownById = new Map(knownStations.map((station) => [station.id, station]));
  const favoriteRows = fmFavorites.map((favorite): FmHybridRow => {
    const { freqHz, sourceId, label } = favorite;
    const exact = byId.get(sourceId);
    if (exact && fmStationHz(exact.station) === freqHz) return exact;
    const known = knownById.get(sourceId);
    if (known && fmStationHz(known) === freqHz) return project(known);
    return { station: frequencyRow(freqHz, `favorite:${freqHz}`, label, "Saved frequency from the station library.", "Station library"),
      origin: "favorite", favorite: true, reception: null, inSite: false };
  });

  const byFrequency = (left: FmHybridRow, right: FmHybridRow) => left.station.freqMhz - right.station.freqMhz;
  return { rows: rows.sort(byFrequency), favoriteRows: favoriteRows.sort(byFrequency) };
}

export function possibleFmMismatch(identities: FmIdentity[], livePi?: string): boolean {
  const codes = new Set(identities.map(({ pi }) => pi));
  if (livePi) codes.add(livePi);
  return codes.size > 1;
}

export function filterFmHybridRows({ rows, favoriteRows }: FmHybridModel, filter: FmHybridFilter): FmHybridRow[] {
  switch (filter) {
    case "all": return rows;
    case "favorites": return favoriteRows;
    case "received": return rows.filter(({ reception }) => reception !== null);
    case "rds": return rows.filter(({ reception }) => !!reception?.identities.length);
    case "discovered": return rows.filter(({ origin }) => origin === "discovered");
    case "mismatch": return rows.filter(({ reception }) => reception && possibleFmMismatch(reception.identities));
  }
}

export function isCurrentFmDetailStation(station: FmStation, site: FmSite, session: FmSessionSnapshot | null): boolean {
  return !!session && session.state === "active" && !!session.streamId && !session.pendingStation && !session.seeking && !session.scan &&
    (session.site?.key ?? "local") === site.key && session.activeStation?.id === station.id && fmStationHz(session.activeStation) === fmStationHz(station);
}

export function currentFmDetailRds(station: FmStation, site: FmSite, session: FmSessionSnapshot | null, rds: FmRds | null): FmRds | null {
  return rds?.freqHz === fmStationHz(station) && isCurrentFmDetailStation(station, site, session) ? rds : null;
}
