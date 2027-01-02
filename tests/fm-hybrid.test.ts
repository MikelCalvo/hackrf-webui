import assert from "node:assert/strict";
import { test } from "node:test";
import type { FmRds } from "../src/lib/fm-rds";
import type { FmReceptionRecord } from "../src/lib/fm-survey";
import type { FmSessionSnapshot } from "../src/lib/radio-session";
import type { FavoriteStation } from "../src/lib/station-library";
import type { FmStation } from "../src/lib/types";

const modulePath: string = "../src/lib/fm-hybrid";
const api = (): Promise<typeof import("../src/lib/fm-hybrid")> => import(modulePath).catch((error) => {
  if (error.code === "ERR_MODULE_NOT_FOUND") assert.fail("The FM hybrid projection is not available");
  throw error;
});
const site = { key: "city:es-bilbao", label: "Bilbao, ES" };
const scope = { cityId: "es-bilbao", cityName: "Bilbao", countryId: "spain" };
const hz = 88_000_000;
function station(id: string, name: string, cityId = scope.cityId, freqHz = hz): FmStation {
  return { id, name, freqMhz: freqHz / 1e6, description: "Programmed notes", tags: [], source: "Fixture", verifiedAt: "", curated: true,
    location: { cityId, cityName: cityId === scope.cityId ? "Bilbao" : "Another city", countryId: "spain", countryName: "Spain", countryCode: "ES", regionId: "europe", regionName: "Europe", label: "Spain" } };
}
const preset = station("catalog", "Original program");
const manual = { ...station("custom-preset", "My label", "spain-bilbao-123", 99_100_000), curated: false,
  location: { ...preset.location, cityId: "spain-bilbao-123" } };
const firstAt = 1_700_000_000_000;
const idOne = { pi: "E124", names: ["FRAGMENT", "SECOND"], alternativeFrequenciesHz: [93_900_000], firstAt, lastAt: firstAt + 1000 };
const idTwo = { ...idOne, pi: "F135", names: ["OTHER"], alternativeFrequenciesHz: [] };
const record: FmReceptionRecord = { freqHz: hz, firstAt, lastAt: firstAt + 2000, bestSnrDb: 20.5, identities: [idOne, idTwo] };
const favorite = (freqHz: number, label: string, sourceId = "saved"): FavoriteStation => ({ module: "fm", freqHz, label, sourceId, bandId: null, channelNumber: null, folderId: null, notes: "", color: "none" });

test("uses exact site and Hz without replacing catalog or custom names with PS", async () => {
  const { buildFmHybridRows } = await api();
  const foreign = station("other-city", "Denmark relay", "different-city");
  const neighbor = station("nearby", "Nearby frequency", scope.cityId, hz + 1000);
  const catalog = [preset, foreign, neighbor, manual];
  const { rows } = buildFmHybridRows({ site, scope, catalog, knownStations: catalog, records: [record, { ...record, freqHz: 99_100_000 }], favorites: [], showDiscoveries: true });
  const row = (id: string) => rows.find(({ station }) => station.id === id)!;
  assert.equal(rows.length, 4);
  assert.equal(row(preset.id).station, preset);
  assert.equal(row(manual.id).station, manual);
  assert.equal(row(preset.id).reception, record);
  assert.deepEqual(row(manual.id).reception?.identities, [idOne, idTwo]);
  assert.equal(row(foreign.id).reception, null);
  assert.equal(row(neighbor.id).reception, null);
});

test("a transient dial selection keeps its own name and links local evidence even outside the catalog filter", async () => {
  const hybrid = await api();
  const transient = station("dial:88000000", "FM 88.00", "manual");
  assert.equal(typeof hybrid.fmDetailRow, "function");
  const row = hybrid.fmDetailRow(transient, site, scope, [record]);
  assert.equal(row.origin, "manual");
  assert.equal(row.reception, record);
  assert.equal(row.station, transient);
  assert.equal(hybrid.fmDetailRow(station("elsewhere", "Other", "foreign"), site, scope, [record]).reception, null);
});

test("marks the entries that reception at this site can link to", async () => {
  const { buildFmHybridRows, fmDetailRow } = await api();
  const foreign = station("other-city", "Denmark relay", "different-city");
  const unknown = { ...record, freqHz: 107_900_000 };
  const model = buildFmHybridRows({ site, scope, catalog: [preset, foreign], knownStations: [preset, foreign], records: [unknown],
    favorites: [favorite(104_000_000, "Elsewhere")], showDiscoveries: true });
  const row = (id: string) => [...model.rows, ...model.favoriteRows].find(({ station }) => station.id === id)!;
  assert.deepEqual([row(preset.id).reception, row(preset.id).inSite], [null, true]);
  assert.equal(row(foreign.id).inSite, false);
  assert.equal(row(`discovered:${site.key}:${unknown.freqHz}`).inSite, true);
  assert.equal(row("favorite:104000000").inSite, false);
  assert.equal(fmDetailRow(station("dial:88000000", "FM 88.00", "manual"), site, scope, []).inSite, true);
  assert.equal(fmDetailRow(foreign, site, scope, [record]).inSite, false);
});

test("map areas show local reception and do not let an unrelated catalog city hide a discovery", async () => {
  const { buildFmHybridRows, filterFmHybridRows } = await api();
  const grid = { key: "grid:43.32,-3.01", label: "Area 43.32,-3.01" };
  const other = station("other", "Unrelated relay", "different-city", 92000000);
  const model = buildFmHybridRows({ site: grid, scope, catalog: [preset, other], knownStations: [preset, other],
    records: [record, { ...record, freqHz: 92000000 }], favorites: [], showDiscoveries: true });
  assert.deepEqual(filterFmHybridRows(model, "received").map(({ station }) => station.name), ["Original program", "FM 92"]);
  assert.equal(model.rows.find((row) => row.station.id === "other")?.reception, null);
});

test("deduplicates received frequencies and does not rebrand hidden presets as discoveries", async () => {
  const { buildFmHybridRows } = await api();
  const unknown = { ...record, freqHz: 107_900_000 };
  const { rows } = buildFmHybridRows({ site, scope, catalog: [], knownStations: [preset, manual], records: [record, unknown, unknown, { ...record, freqHz: 99_100_000 }], favorites: [], showDiscoveries: true });
  assert.deepEqual(rows.map(({ station, origin }) => [station.name, origin]), [["FM 107.9", "discovered"]]);
  assert.equal(rows[0].reception, unknown);
});

test("filters received, RDS, discoveries and favorites without using live data", async () => {
  const { buildFmHybridRows, filterFmHybridRows } = await api();
  const unreceived = station("unreceived", "Unheard", scope.cityId, 86_000_000);
  const unknown = { ...record, freqHz: 107_900_000, identities: [] };
  const catalog = [preset, unreceived];
  const otherModule = { ...favorite(105_000_000, "Not FM"), module: "pmr" } as const;
  const model = buildFmHybridRows({ site, scope, catalog, knownStations: catalog, records: [record, unknown], favorites: [favorite(hz, "Saved name", preset.id), favorite(104_000_000, "Elsewhere"), favorite(unknown.freqHz, "Saved discovery", `discovered:${site.key}:${unknown.freqHz}`), otherModule], showDiscoveries: true });
  const names = (view: Parameters<typeof filterFmHybridRows>[1]) => filterFmHybridRows(model, view).map(({ station }) => station.name);
  assert.deepEqual(names("all"), ["Unheard", "Original program", "FM 107.9"]);
  assert.deepEqual(names("received"), ["Original program", "FM 107.9"]);
  assert.deepEqual(names("rds"), ["Original program"]);
  assert.deepEqual(names("discovered"), ["FM 107.9"]);
  assert.deepEqual(names("mismatch"), ["Original program"]);
  assert.deepEqual(names("favorites"), ["Original program", "Elsewhere", "FM 107.9"]);
});

test("keeps independent saved labels at a discovered frequency without assigning their owners", async () => {
  const { buildFmHybridRows } = await api();
  const model = buildFmHybridRows({ site, scope, catalog: [], knownStations: [], records: [record],
    favorites: [favorite(hz, "Old location preset", "discovered:city:elsewhere:88000000")], showDiscoveries: true });
  assert.equal(model.rows[0].station.name, "FM 88");
  assert.equal(model.favoriteRows[0].station.name, "Old location preset");
  assert.equal(model.favoriteRows[0].reception, null);
});

test("possible mismatch requires different PIs, not changing PS or duplicate identifiers", async () => {
  const { possibleFmMismatch } = await api();
  assert.equal(possibleFmMismatch([idOne, { ...idOne, names: ["THIRD"] }]), false);
  assert.equal(possibleFmMismatch([idOne], "E124"), false);
  assert.equal(possibleFmMismatch([idOne], "F135"), true);
  assert.equal(possibleFmMismatch([idOne, idTwo]), true);
});

test("live details are scoped to the current station, site and stable tune", async () => {
  const { currentFmDetailRds } = await api();
  const now = new Date(firstAt).toISOString();
  const rds: FmRds = { freqHz: hz, updatedAt: now, pi: "E124", ps: "HI", artist: null, title: null, pty: 0, ptyLabel: "None", alternativeFrequenciesHz: [], radioText: null };
  const session: FmSessionSnapshot = { id: "live", kind: "fm", module: "fm", state: "active", startedAt: now, updatedAt: now, controls: { lna: 0, vga: 0, audioGain: 1 }, activeStation: preset, pendingStation: null, streamId: "stream", site, telemetry: null, spectrum: null, audioAvailable: false, message: "", lastError: null };
  assert.equal(currentFmDetailRds(preset, site, session, rds), rds);
  assert.equal(currentFmDetailRds(station("other", "Different", "other-city"), site, session, rds), null);
  assert.equal(currentFmDetailRds(preset, { key: "local", label: "Local" }, session, rds), null);
  assert.equal(currentFmDetailRds(preset, site, { ...session, seeking: 1 }, rds), null);
  assert.equal(currentFmDetailRds(preset, site, { ...session, scan: { id: "scan", stage: "restore", index: 1, total: 1, freqHz: hz, originHz: hz, found: 0, cancelling: false } }, rds), null);
  assert.equal(currentFmDetailRds(preset, site, session, { ...rds, freqHz: hz + 1 }), null);
});
