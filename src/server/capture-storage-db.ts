import "server-only";

import path from "node:path";

import type { StorageCapture } from "@/lib/capture-storage";
import type { AudioCaptureModule } from "@/lib/types";
import { sqliteDb } from "@/server/db/client";
import { legacyAliases } from "@/server/capture-storage-fs";

export const modules = ["pmr", "airband", "maritime", "morse"] as const;
export const isModule = (value: string): value is AudioCaptureModule => modules.some((module) => module === value);
export const MAX_CAPTURES = 10_000;
const MAX_LINKS = 50_000;
const marks = (values: string[]) => values.map(() => "?").join(",");

export type Session = {
  id: string;
  module: AudioCaptureModule;
  status: string;
  started_at_ms: number;
  ended_at_ms: number | null;
  freq_hz: number | null;
  stream_id: string | null;
  legacy_owner: string | null;
  activity_event_id: string | null;
  burst_event_id: string | null;
  radio_session_id: string | null;
  updated_at_ms: number;
  review: StorageCapture["review"];
  review_updated: number | null;
  protected_at_ms: number | null;
  busy: 0 | 1;
};

export type CaptureFile = {
  id: string;
  capture_session_id: string;
  kind: string;
  format: string;
  relative_path: string;
  byte_size: number | null;
  sha256: string | null;
  sample_rate: number | null;
  created_at_ms: number;
  metadata_json: string | null;
};

const sessionSql = `SELECT c.id, c.module, c.status, c.started_at_ms, c.ended_at_ms, c.freq_hz, c.stream_id,
  c.activity_event_id, c.burst_event_id, c.radio_session_id, c.updated_at_ms,
  CASE WHEN c.stream_id IS NULL AND json_valid(c.metadata_json) AND json_valid(b.metadata_json)
    AND b.activity_event_id = c.activity_event_id AND b.module = c.module
    THEN CASE WHEN json_extract(c.metadata_json, '$.sessionId') = json_extract(b.metadata_json, '$.sessionId')
      THEN json_extract(c.metadata_json, '$.sessionId') END END AS legacy_owner,
  coalesce(r.status, 'pending') AS review, r.updated_at_ms AS review_updated, p.protected_at_ms,
  EXISTS(SELECT 1 FROM analysis_jobs j WHERE j.capture_session_id = c.id
    AND j.status NOT IN ('completed','completed_no_text','completed_partial','failed','cancelled','skipped')) AS busy
  FROM capture_sessions c LEFT JOIN capture_reviews r ON r.capture_session_id = c.id
  LEFT JOIN capture_protection p ON p.capture_session_id = c.id
  LEFT JOIN burst_events b ON b.id = c.burst_event_id`;

export function sessions(ids?: string[]): Session[] {
  if (ids) return sqliteDb.prepare(`${sessionSql} WHERE c.id IN (${marks(ids)}) ORDER BY c.id`).all(...ids) as Session[];
  return sqliteDb.prepare(`${sessionSql} WHERE c.module IN ('pmr','airband','maritime','morse')
    ORDER BY c.started_at_ms DESC, c.id ASC LIMIT ?`).all(MAX_CAPTURES + 1) as Session[];
}

export function files(ids: string[]): CaptureFile[] {
  if (!ids.length) return [];
  return sqliteDb.prepare(`SELECT id, capture_session_id, kind, format, relative_path, byte_size,
    sha256, sample_rate, created_at_ms, CASE WHEN length(metadata_json) <= 8192 THEN metadata_json
    WHEN metadata_json IS NOT NULL THEN 'oversized' END AS metadata_json
    FROM capture_files WHERE capture_session_id IN (${marks(ids)}) ORDER BY capture_session_id, id
    LIMIT ?`).all(...ids, 4 * ids.length + 1) as CaptureFile[];
}

// Check the conservative legacy normalization as well. A malformed alias is not
// authority, but it can still name evidence consumed by the older APIs.
export function normalizeLegacyPath(value: string): string {
  return path.posix.normalize(value.replace(/\\/g, "/").replace(/^\/+/, ""));
}

export function links() {
  const known = new Map<string, Set<string>>();
  const aliases = legacyAliases();
  const targets = new Map<string, Set<string>>();
  let count = 0;
  function collect(values: Iterable<unknown>): boolean {
    for (const raw of values) {
      if (++count > MAX_LINKS) return false;
      const row = raw as { path: string; owner: string };
      if (typeof row.path !== "string" || row.path.length > 4096) return false;
      const name = normalizeLegacyPath(row.path);
      let inode: string | null;
      try { inode = aliases(name); } catch { return false; }
      const owners = known.get(name) ?? (inode ? targets.get(inode) : null) ?? new Set<string>();
      owners.add(row.owner);
      known.set(name, owners);
      if (inode) targets.set(inode, owners);
    }
    return true;
  }
  if (!collect(sqliteDb.prepare(`SELECT relative_path AS path, 'file:' || id AS owner FROM capture_files`).iterate())) return null;
  const references = (kind: "wav" | "iq") => sqliteDb.prepare(`SELECT 'capture:' || j.capture_session_id AS owner,
    json_extract(CASE WHEN json_valid(f.data_json) THEN f.data_json ELSE '{}' END, '$.evidence.${kind}.path') AS path
    FROM analysis_findings f JOIN analysis_jobs j ON j.id = f.analysis_job_id WHERE f.kind = 'morse_decode' AND path IS NOT NULL`);
  return collect(references("wav").iterate()) && collect(references("iq").iterate()) ? known : null;
}

export function hasExclusiveOwner(known: ReadonlyMap<string, ReadonlySet<string>>, file: CaptureFile): boolean {
  const owners = known.get(file.relative_path);
  return owners?.has(`file:${file.id}`) === true && [...owners].every((owner) =>
    owner === `file:${file.id}` || owner === `capture:${file.capture_session_id}`);
}

export function fingerprint(rows: Session[], selected: CaptureFile[]): string {
  const ids = rows.map(({ id }) => id);
  const linked = [
    // Include authoritative ownership, reviews, job/evidence bindings and activity/burst links.
    `SELECT j.id, j.status, j.burst_event_id, j.started_at_ms, j.ended_at_ms
      FROM analysis_jobs j WHERE j.capture_session_id IN ($) ORDER BY j.id`,
    `SELECT f.id, f.analysis_job_id, f.kind, f.created_at_ms, f.data_json FROM analysis_findings f JOIN analysis_jobs j
      ON j.id = f.analysis_job_id WHERE j.capture_session_id IN ($) ORDER BY f.id`,
    `SELECT t.id, t.capture_session_id, t.created_at_ms, t.engine, t.text, t.segments_json
      FROM capture_transcripts t WHERE t.capture_session_id IN ($) ORDER BY t.id`,
    `SELECT id, capture_session_id, tag, source, score, created_at_ms FROM capture_tags WHERE capture_session_id IN ($) ORDER BY id`,
    `SELECT c.id, a.module, a.started_at_ms, a.ended_at_ms, a.stream_id, a.radio_session_id, a.metadata_json,
      b.module, b.activity_event_id, b.updated_at_ms, b.stream_id, b.radio_session_id, b.metadata_json,
      c.metadata_json, c.scan_run_id, r.priority, r.notes FROM capture_sessions c
      LEFT JOIN activity_events a ON a.id = c.activity_event_id LEFT JOIN burst_events b ON b.id = c.burst_event_id
      LEFT JOIN capture_reviews r ON r.capture_session_id = c.id WHERE c.id IN ($) ORDER BY c.id`,
  ].map((sql) => {
    const result = sqliteDb.prepare(`${sql.replace("$", marks(ids))} LIMIT 1001`).raw(true).all(...ids) as unknown[][];
    if (result.length > 1000 || result.some((row) => row.some((field) => typeof field === "string" && field.length > 32_768))) {
      throw new Error("Capture metadata exceeds the verification limit.");
    }
    return result;
  });
  return JSON.stringify([rows, selected, linked]);
}

export function setProtection(ids: string[], protect: boolean) {
  return sqliteDb.transaction(() => {
    const found = sessions(ids);
    if (found.length !== ids.length || found.some(({ module }) => !isModule(module))) return false;
    const statement = sqliteDb.prepare(protect
      ? `INSERT INTO capture_protection (capture_session_id, protected_at_ms) VALUES (?, ?)
          ON CONFLICT(capture_session_id) DO NOTHING`
      : `DELETE FROM capture_protection WHERE capture_session_id = ?`);
    for (const id of ids) {
      if (protect) statement.run(id, Date.now());
      else statement.run(id);
    }
    return true;
  }).immediate();
}

export function deleteRows(ids: string[]) {
  return sqliteDb.prepare(`DELETE FROM capture_sessions WHERE id IN (${marks(ids)})`).run(...ids).changes;
}
