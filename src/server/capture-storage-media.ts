import "server-only";

import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";

import type { StorageCapture } from "@/lib/capture-storage";
import { hasExclusiveOwner } from "@/server/capture-storage-db";
import type { CaptureFile, Session } from "@/server/capture-storage-db";
import { anchoredDir, captureRoot, directoryIdentity, fdPath, fileIdentity, missing, openMedia, ownsMedia, regularMedia, safeRelative } from "@/server/capture-storage-fs";

export type Media = { row: CaptureFile; parent: string; leaf: string; directory: string; identity: string; size: number; ext: "wav" | "cs8" };
export type Inspection = { issue: StorageCapture["issue"]; media: Media[]; linked: boolean; owned: boolean };

const component = /^[A-Za-z0-9_-]{1,128}$/;
export const validId = (id: unknown): id is string => typeof id === "string" && component.test(id);

function fileLocation(session: Session, row: CaptureFile) {
  const relative = row.relative_path;
  if (!safeRelative(relative)) return null;
  const ext: Media["ext"] | null = row.kind === "audio" && row.format === "wav" ? "wav"
    : row.kind === "raw_iq" && row.format === "cs8" ? "cs8" : null;
  if (!ext) return null;
  const parts = relative.split("/");
  // Older recordings used stream-<epoch> and predate stream_id. Require
  // independent agreement with the linked burst, never infer from a filename.
  const legacy = session.legacy_owner;
  const owner = session.stream_id ?? (legacy && /^stream-\d{13}$/.test(legacy) ? legacy : session.id);
  const leaf = parts[5];
  if (!validId(owner) || parts.length !== 6 || parts[3] !== session.module || parts[4] !== owner
    || !/^\d{4}$/.test(parts[0]) || !/^(?:0[1-9]|1[0-2])$/.test(parts[1]) || !/^(?:0[1-9]|[12]\d|3[01])$/.test(parts[2])
    || !new RegExp(`^(?:\\d{8}_\\d{9}_activity|activity|audio|iq)\\.${ext}$`).test(leaf)) return null;
  return { ext, leaf, parent: path.join(captureRoot, ...parts.slice(0, -1)) };
}

export async function inspect(session: Session, rows: CaptureFile[],
  links: ReadonlyMap<string, ReadonlySet<string>> | null): Promise<Inspection> {
  const result: Inspection = { issue: rows.length ? null : "incomplete", media: [], linked: links === null, owned: true };
  if (rows.length > 2) return { ...result, issue: "unsafe" };
  const paths = new Set(rows.map(({ relative_path }) => relative_path));
  const setIssue = (issue: NonNullable<StorageCapture["issue"]>) => {
    if (!result.issue || issue === "unsafe" || (issue === "missing" && result.issue === "incomplete")) result.issue = issue;
  };
  const kinds = new Set<string>();
  for (const row of rows) {
    const location = fileLocation(session, row);
    if (!location || kinds.has(location.ext)) {
      setIssue("unsafe");
      continue;
    }
    kinds.add(location.ext);
    const { parent, leaf, ext } = location;
    try {
      const directory = await anchoredDir(parent);
      try {
        const handle = await openMedia(directory, leaf);
        try {
          const stats = await handle.stat({ bigint: true });
          const size = Number(stats.size);
          if (!regularMedia(stats)) { setIssue("unsafe"); continue; }
          if (!ownsMedia(stats)) result.owned = false;
          if (row.byte_size !== size || size < (ext === "wav" ? 46 : 2) || size % 2 !== 0) setIssue("incomplete");
          if (row.sha256 !== null && !/^[\da-f]{64}$/i.test(row.sha256)) setIssue("unsafe");
          if (ext === "wav" && size >= 44 && !result.issue) {
            const header = Buffer.alloc(44);
            const { bytesRead } = await handle.read(header, 0, 44, 0);
            // Fixed header written by hackrf_audio_stream; other layouts aren't trusted for deletion.
            if (bytesRead !== 44 || header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 16) !== "WAVEfmt "
              || header.readUInt32LE(4) !== size - 8 || header.readUInt32LE(16) !== 16 || header.readUInt16LE(20) !== 1
              || header.toString("ascii", 36, 40) !== "data" || header.readUInt32LE(40) !== size - 44) setIssue("incomplete");
          }
          const identity = fileIdentity(stats);
          if (fileIdentity(await lstat(fdPath(directory.fd, leaf), { bigint: true })) !== identity) {
            setIssue("unsafe");
            continue;
          }
          if (links && !hasExclusiveOwner(links, row)) result.linked = true;
          const counterpart = row.relative_path.slice(0, -(ext.length)) + (ext === "wav" ? "cs8" : "wav");
          if (!paths.has(counterpart)) {
            try {
              await lstat(fdPath(directory.fd, path.posix.basename(counterpart)));
              result.linked = true; // An untracked or separately owned half of the same recording.
            } catch (error) {
              if (!missing(error)) setIssue("unsafe");
              if (links?.has(counterpart)) result.linked = true;
            }
          }
          result.media.push({ row, ...location, directory: directoryIdentity(await directory.stat({ bigint: true })), identity, size });
        } finally { await handle.close(); }
      } finally { await directory.close(); }
    } catch (error) {
      setIssue(missing(error) ? "missing" : "unsafe");
    }
  }
  const stems = new Set(result.media.map(({ parent, leaf }) => `${parent}/${leaf.slice(0, leaf.lastIndexOf("."))}`));
  if (stems.size > 1) setIssue("unsafe");
  return result;
}

// Only files with a persisted digest require a payload scan during cleanup.
// Account for the whole request using descriptor sizes, never SQLite estimates.
const MAX_DIGEST_BYTES = 512 * 1024 * 1024;
export const digestLimitMessage = "Checksum verification exceeds 512 MiB. Select a smaller batch in System Status.";
export function overDigestLimit(media: Media[]): boolean {
  return media.reduce((bytes, file) => bytes + (file.row.sha256 === null ? 0 : file.size), 0) > MAX_DIGEST_BYTES;
}

export class DigestLimitExceeded extends Error {}

export async function verifyDigests(media: Media[]) {
  if (overDigestLimit(media)) throw new DigestLimitExceeded();
  for (const file of media) {
    const expected = file.row.sha256;
    if (expected === null) continue;
    const directory = await anchoredDir(file.parent);
    try {
      if (directoryIdentity(await directory.stat({ bigint: true })) !== file.directory) return false;
      const handle = await openMedia(directory, file.leaf);
      try {
        // Reopening must not turn a replacement or growing recording into a larger read.
        const stats = await handle.stat({ bigint: true });
        if (!regularMedia(stats) || fileIdentity(stats) !== file.identity) return false;
        const hash = createHash("sha256");
        const chunk = Buffer.allocUnsafe(Math.min(256 * 1024, file.size));
        for (let offset = 0; offset < file.size;) {
          const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, file.size - offset), offset);
          if (!bytesRead) return false;
          hash.update(chunk.subarray(0, bytesRead));
          offset += bytesRead;
        }
        if (hash.digest("hex") !== expected.toLowerCase()
          || fileIdentity(await lstat(fdPath(directory.fd, file.leaf), { bigint: true })) !== file.identity) return false;
      } finally { await handle.close(); }
    } finally { await directory.close(); }
  }
  return true;
}

export function blockedReason(session: Session, checked: Inspection, activeStream: string | null): string | null {
  if (session.protected_at_ms !== null) return "Recording is explicitly protected.";
  if (session.review === "kept" || session.review === "flagged") return "Review keeps this recording.";
  if (!(["pending", "discarded"] as string[]).includes(session.review)) return "Unrecognized review state.";
  if (writing(session, activeStream)) return "Recording or analysis is still active.";
  if (checked.issue) return "Recording is missing, incomplete, or unsafe.";
  if (checked.linked) return "Recording is shared, linked to evidence, or its ownership could not be verified.";
  if (!checked.owned) return "Only files owned by the WebUI account can be safely removed.";
  return null;
}

export function writing(session: Session, activeStream: string | null): boolean {
  return (session.status !== "saved" && session.status !== "completed") || session.ended_at_ms === null
    || (activeStream !== null && (session.stream_id === activeStream || session.legacy_owner === activeStream || session.id === activeStream)) || session.busy === 1;
}
