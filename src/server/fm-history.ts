import "server-only";

import { existsSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

import type { FmHistory, FmIdentity, FmObservation, FmReceptionRecord, FmScan, FmSite } from "@/lib/fm-survey";
import { FM_HIGH, FM_LOW } from "@/lib/fm-tuner";
import { isHackrfSimulatorEnabled } from "@/server/hackrf-simulator";

const MAX_NAMES_PER_PI = 8;
const MAX_SCANS = 20;
const MAX_DATE_MS = 8.64e15;
const NON_PRINTING = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const SCAN_ORDER = "ended_at DESC, started_at DESC, id";
const FM_SCOPE = "site_key = ? AND simulated = ?";

type Scope = [siteKey: string, simulated: number];
type IdentityRow = Omit<FmIdentity, "names" | "alternativeFrequenciesHz"> & { freqHz: number; afJson: string };
type NameRow = { freqHz: number; pi: string; name: string };
type ScanRow = Omit<FmScan, "site" | "results"> & { label: string; resultsJson: string };

export function isFmHistorySiteKey(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 128 && !/[^a-zA-Z0-9:_.,-]/.test(value);
}

function isPrintable(value: unknown, length: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && !NON_PRINTING.test(value) && [...value].length <= length;
}

function validateSite(site: FmSite): void {
  if (!isFmHistorySiteKey(site?.key) || !isPrintable(site?.label, 96)) throw new TypeError("Invalid FM site.");
}

function isTimestamp(at: number): boolean {
  return Number.isSafeInteger(at) && at >= 0 && at <= MAX_DATE_MS;
}

function normalizeObservation(input: FmObservation): FmObservation {
  const { freqHz, at, snrDb } = input;
  if (!Number.isInteger(freqHz) || freqHz < FM_LOW || freqHz > FM_HIGH || !isTimestamp(at) ||
      (snrDb !== null && !Number.isFinite(snrDb))) {
    throw new TypeError("Invalid FM observation.");
  }
  if (input.pi === null) return { freqHz, at, snrDb, pi: null, ps: null, alternativeFrequenciesHz: [] };
  if (typeof input.pi !== "string" || input.pi.length !== 4 || !/^[1-9a-f][0-9a-f]{3}$/i.test(input.pi)) {
    throw new TypeError("Invalid FM programme identification.");
  }

  // PS is at most eight RDS characters, never free RadioText. AF codes 1..204
  // represent 87.6–107.9 MHz at 100 kHz intervals, excluding the tuned carrier.
  const ps = typeof input.ps === "string" && !NON_PRINTING.test(input.ps) ? input.ps.trim() : null;
  const alternatives = Array.isArray(input.alternativeFrequenciesHz) ? input.alternativeFrequenciesHz : [];
  const alternativeFrequenciesHz = [...new Set(alternatives.filter((hz) =>
    Number.isInteger(hz) && hz >= 87_600_000 && hz <= 107_900_000 && hz % 100_000 === 0 && hz !== freqHz,
  ))].sort((a, b) => a - b);
  return {
    freqHz, at, snrDb, pi: input.pi.toUpperCase(), ps: isPrintable(ps, 8) ? ps : null, alternativeFrequenciesHz,
  };
}

function writer(): Database.Database {
  // The shared writer auto-migrates on import. Do not initialize it from GET.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { sqliteDb }: typeof import("@/server/db/client") = require("@/server/db/client");
  return sqliteDb;
}

function mergeObservation(db: Database.Database, scope: Scope, observation: FmObservation): void {
  const { freqHz, at, snrDb, pi, ps, alternativeFrequenciesHz } = observation;
  db.prepare(`
    INSERT INTO fm_receptions (site_key, simulated, freq_hz, first_at, last_at, best_snr_db)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (site_key, simulated, freq_hz) DO UPDATE SET
      first_at = min(first_at, excluded.first_at),
      last_at = max(last_at, excluded.last_at),
      best_snr_db = CASE
        WHEN best_snr_db IS NULL THEN excluded.best_snr_db
        WHEN excluded.best_snr_db IS NULL THEN best_snr_db
        ELSE max(best_snr_db, excluded.best_snr_db)
      END
  `).run(...scope, freqHz, at, at, snrDb);
  if (pi === null) return;

  db.prepare(`
    INSERT INTO fm_identities (site_key, simulated, freq_hz, pi, first_at, last_at, af_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (site_key, simulated, freq_hz, pi) DO UPDATE SET
      first_at = min(first_at, excluded.first_at),
      last_at = max(last_at, excluded.last_at),
      af_json = CASE WHEN excluded.af_json = '[]' THEN af_json ELSE (
        SELECT json_group_array(value ORDER BY value) FROM (
          SELECT value FROM json_each(af_json)
          UNION SELECT value FROM json_each(excluded.af_json)
        )
      ) END
  `).run(...scope, freqHz, pi, at, at, JSON.stringify(alternativeFrequenciesHz));
  if (ps === null) return;

  db.prepare(`
    INSERT INTO fm_identity_names (site_key, simulated, freq_hz, pi, name, last_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (site_key, simulated, freq_hz, pi, name) DO UPDATE SET last_at = max(last_at, excluded.last_at)
  `).run(...scope, freqHz, pi, ps, at);
  const identity = `${FM_SCOPE} AND freq_hz = ? AND pi = ?`;
  const params = [...scope, freqHz, pi];
  db.prepare(`
    DELETE FROM fm_identity_names WHERE ${identity} AND name IN (
      SELECT name FROM fm_identity_names WHERE ${identity} ORDER BY last_at DESC, name LIMIT -1 OFFSET ?
    )
  `).run(...params, ...params, MAX_NAMES_PER_PI);
}

export function recordFmObservation(site: FmSite, observation: FmObservation): void {
  validateSite(site);
  const normalized = normalizeObservation(observation);
  const scope: Scope = [site.key, Number(isHackrfSimulatorEnabled())];
  const db = writer();
  db.transaction(() => mergeObservation(db, scope, normalized)).immediate();
}

export function saveFmScan(scan: FmScan): void {
  const { site, id, startedAt, endedAt, status } = scan;
  validateSite(site);
  if (!isPrintable(id, 128) || !isTimestamp(startedAt) || !isTimestamp(endedAt) || endedAt < startedAt ||
      (status !== "complete" && status !== "cancelled" && status !== "failed") || !Array.isArray(scan.results)) {
    throw new TypeError("Invalid FM scan.");
  }
  const confirmed = new Map<number, FmObservation>();
  for (const result of scan.results) {
    const observation = normalizeObservation(result);
    if (observation.at < startedAt || observation.at > endedAt) throw new TypeError("Observation outside FM scan.");
    const previous = confirmed.get(observation.freqHz);
    if (!previous || observation.at > previous.at) confirmed.set(observation.freqHz, observation);
  }
  const results = [...confirmed.values()].sort((a, b) => a.freqHz - b.freqHz);
  const scope: Scope = [site.key, Number(isHackrfSimulatorEnabled())];
  const db = writer();
  db.transaction(() => {
    const saved = db.prepare(`
      INSERT INTO fm_scans (site_key, simulated, id, site_label, started_at, ended_at, status, results_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (site_key, simulated, id) DO NOTHING
    `).run(...scope, id, site.label, startedAt, endedAt, status, JSON.stringify(results));
    if (saved.changes === 0) return;
    for (const observation of results) mergeObservation(db, scope, observation);
    db.prepare(`
      DELETE FROM fm_scans WHERE ${FM_SCOPE} AND id IN (
        SELECT id FROM fm_scans WHERE ${FM_SCOPE} ORDER BY ${SCAN_ORDER} LIMIT -1 OFFSET ?
      )
    `).run(...scope, ...scope, MAX_SCANS);
  }).immediate();
}

export function readFmHistory(siteKey: string): FmHistory {
  if (!isFmHistorySiteKey(siteKey)) throw new TypeError("Invalid FM site key.");
  const simulated = isHackrfSimulatorEnabled();
  const scope: Scope = [siteKey, Number(simulated)];
  const empty: FmHistory = { stations: [], scans: [], simulated };
  const dbPath = process.env.HACKRF_WEBUI_DB_PATH?.trim()
    || path.join(/*turbopackIgnore: true*/ process.cwd(), "db", "app.sqlite");
  if (!existsSync(dbPath)) return empty;

  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return db.transaction(() => {
      // A predecessor database without the FM migration has no FM history.
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fm_receptions'").get()) return empty;
      const stations: FmReceptionRecord[] = db.prepare(`
        SELECT freq_hz AS freqHz, first_at AS firstAt, last_at AS lastAt, best_snr_db AS bestSnrDb
        FROM fm_receptions WHERE ${FM_SCOPE} ORDER BY freq_hz
      `).all(...scope).map((row) => ({ ...(row as Omit<FmReceptionRecord, "identities">), identities: [] }));
      const byFrequency = new Map(stations.map((station) => [station.freqHz, station]));
      const names = new Map<string, string[]>();
      for (const { freqHz, pi, name } of db.prepare(`
        SELECT freq_hz AS freqHz, pi, name FROM fm_identity_names
        WHERE ${FM_SCOPE} ORDER BY freq_hz, pi, last_at DESC, name
      `).all(...scope) as NameRow[]) {
        const key = `${freqHz}:${pi}`;
        let values = names.get(key);
        if (!values) names.set(key, values = []);
        values.push(name);
      }
      for (const { freqHz, pi, firstAt, lastAt, afJson } of db.prepare(`
        SELECT freq_hz AS freqHz, pi, first_at AS firstAt, last_at AS lastAt, af_json AS afJson
        FROM fm_identities WHERE ${FM_SCOPE} ORDER BY freq_hz, last_at DESC, pi
      `).all(...scope) as IdentityRow[]) {
        byFrequency.get(freqHz)?.identities.push({
          pi, firstAt, lastAt, names: names.get(`${freqHz}:${pi}`) ?? [],
          alternativeFrequenciesHz: JSON.parse(afJson) as number[],
        });
      }
      const scans = (db.prepare(`
        SELECT id, site_label AS label, started_at AS startedAt, ended_at AS endedAt, status, results_json AS resultsJson
        FROM fm_scans WHERE ${FM_SCOPE} ORDER BY ${SCAN_ORDER} LIMIT ?
      `).all(...scope, MAX_SCANS) as ScanRow[]).map(({ label, resultsJson, ...scan }) => ({
        ...scan, site: { key: siteKey, label }, results: JSON.parse(resultsJson) as FmObservation[],
      }));
      return { stations, scans, simulated };
    })();
  } finally {
    db.close();
  }
}
