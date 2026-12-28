import "server-only";

import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseFrequencyMhz } from "@/lib/frequency-input";
import { normalizePaletteText, scorePaletteText, type PaletteSearchResponse } from "@/lib/command-palette";
import type { CatalogCountryShard } from "@/lib/types";
import { sqliteDb } from "@/server/db/client";

type Station = PaletteSearchResponse["stations"][number];
type IndexedStation = { station: Station; label: string; text: string };
const countryCache = new Map<string, Promise<IndexedStation[]>>();
const COUNTRY_CACHE_LIMIT = 3;
const STATION_LIMIT = 8;

async function getCountryIndex(country: string): Promise<IndexedStation[]> {
  // One trusted local shard, never arbitrary paths or eager world-catalog imports.
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(country)) return [];
  const cached = countryCache.get(country);
  if (cached) {
    countryCache.delete(country);
    countryCache.set(country, cached);
    return cached;
  }
  const file = path.join(/* turbopackIgnore: true */ process.cwd(), "public", "catalog", "countries", `${country}.json`);
  const pending = readFile(file, "utf8").then((json) => {
    const shard = JSON.parse(json) as CatalogCountryShard;
    const cityNames = new Map(shard.cities.map(({ id, name }) => [id, name]));
    const countryName = shard.country.name;
    return shard.stations.map(({ id, name, freqMhz, cityId, tags }) => {
      const city = cityNames.get(cityId) ?? "";
      return { station: { id, name, freqMhz, city, country: countryName }, label: normalizePaletteText(name),
        text: normalizePaletteText(`${name} ${city} ${countryName} ${tags.join(" ")}`) };
    });
  }).catch((error: NodeJS.ErrnoException) => {
    if (countryCache.get(country) === pending) countryCache.delete(country);
    if (error.code === "ENOENT") return [];
    throw error;
  });
  countryCache.set(country, pending);
  if (countryCache.size > COUNTRY_CACHE_LIMIT) countryCache.delete(countryCache.keys().next().value!);
  return pending;
}

export async function searchPaletteStations(query: string, country: string): Promise<Station[]> {
  const needle = normalizePaletteText(query);
  if (!needle) return [];
  const tokens = needle.split(" ");
  const freq = parseFrequencyMhz(query.replace(/\s*mhz\s*$/i, ""));
  if (Number.isFinite(freq) && (freq < 64 || freq > 108)) return [];
  const results: Array<{ station: Station; score: number }> = [];
  for (const { station, label, text } of await getCountryIndex(country)) {
    const score = Number.isFinite(freq) ? (station.freqMhz === freq ? 5 : 0) : scorePaletteText(label, text, needle, tokens);
    if (!score || (results.length >= STATION_LIMIT && score <= results[STATION_LIMIT - 1].score)) continue;
    const at = results.findIndex((entry) => score > entry.score);
    if (at < 0) results.push({ station, score });
    else results.splice(at, 0, { station, score });
    if (results.length > STATION_LIMIT) results.pop();
  }
  return results.map(({ station }) => station);
}

// The full SIGINT listing aggregates facets and starts an analysis worker. This
// projection reads only matching capture metadata and never queues analysis.
export function searchPaletteCaptures(query: string): PaletteSearchResponse["captures"] {
  const rows = sqliteDb.prepare(`
    WITH search_rows AS (
      SELECT c.id, c.module, c.started_at_ms,
        COALESCE(b.freq_hz, c.freq_hz) / 1000000.0 AS freqMhz,
        COALESCE(b.label, a.label,
          CASE WHEN json_valid(b.metadata_json) THEN json_extract(b.metadata_json, '$.channel.label') END,
          CASE WHEN json_valid(c.metadata_json) THEN json_extract(c.metadata_json, '$.label') END,
          upper(c.module) || ' capture') AS label,
        r.notes
      FROM capture_sessions c
      LEFT JOIN burst_events b ON b.id = c.burst_event_id
      LEFT JOIN activity_events a ON a.id = c.activity_event_id
      LEFT JOIN capture_reviews r ON r.capture_session_id = c.id
    )
    SELECT id, module, label, freqMhz FROM search_rows s
    WHERE instr(lower(s.label), @query) > 0 OR instr(lower(s.id), @query) > 0
      OR instr(lower(s.notes), @query) > 0
      OR EXISTS (
        SELECT 1 FROM capture_transcripts t WHERE t.capture_session_id = s.id
          AND (instr(lower(t.text), @query) > 0 OR
            CASE WHEN json_valid(t.segments_json) THEN
              instr(lower(json_extract(t.segments_json, '$.rawMorse')), @query) > 0 END)
      )
    ORDER BY started_at_ms DESC, id DESC LIMIT 6
  `).all({ query: query.toLowerCase() });
  return rows as PaletteSearchResponse["captures"];
}
