import "server-only";

import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import { STORAGE_BATCH_LIMIT, STORAGE_PAGE_SIZE } from "@/lib/capture-storage";
import type { CaptureStorage, StorageAction, StorageCapture, StoragePreview, StorageResult } from "@/lib/capture-storage";
import type { AudioCaptureModule } from "@/lib/types";
import { CleanupConflict, stagedDelete } from "@/server/capture-storage-cleanup";
import { deleteRows, files, fingerprint, hasExclusiveOwner, isModule, links, MAX_CAPTURES, modules, sessions, setProtection } from "@/server/capture-storage-db";
import type { CaptureFile, Session } from "@/server/capture-storage-db";
import { capacity, captureRoot, databaseUsage, scanTree } from "@/server/capture-storage-fs";
import { blockedReason, DigestLimitExceeded, digestLimitMessage, inspect, overDigestLimit, verifyDigests, writing } from "@/server/capture-storage-media";
import type { Inspection, Media } from "@/server/capture-storage-media";
import { ArchiveTooLarge, makeArchive, MAX_ARCHIVE_BYTES, type CaptureArchive } from "@/server/capture-storage-tar";
import { appDbPath, sqliteDb } from "@/server/db/client";
import { hackrfService } from "@/server/hackrf";

export class StorageError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

const conflict = (message = "The selected recordings changed or are unavailable. Refresh storage and try again.") => new StorageError(409, message);
const activeStream = () => hackrfService.peekActiveStream()?.id ?? null;

export const filters = ["all", "protected", "discarded", "issues"] as const;
export type InventoryQuery = { page: number; module?: AudioCaptureModule; filter: (typeof filters)[number] };

function groupFiles(rows: CaptureFile[]) {
  const map = new Map<string, CaptureFile[]>();
  for (const row of rows) {
    const group = map.get(row.capture_session_id);
    if (group) group.push(row);
    else map.set(row.capture_session_id, [row]);
  }
  return map;
}

function summary(session: Session, checked: Inspection, stream: string | null): StorageCapture {
  const bytes = checked.media.reduce((sum, file) => sum + file.size, 0);
  return {
    id: session.id, module: session.module, startedAtMs: session.started_at_ms, freqHz: session.freq_hz,
    review: (["kept", "flagged", "discarded"] as string[]).includes(session.review) ? session.review : "pending",
    protected: session.protected_at_ms !== null,
    bytes, files: checked.media.length, issue: checked.issue,
    exportable: bytes < MAX_ARCHIVE_BYTES && !checked.issue && !checked.linked && !writing(session, stream),
    blockedReason: blockedReason(session, checked, stream) ?? (overDigestLimit(checked.media) ? digestLimitMessage : null),
  };
}

async function collectInventory() {
  const known = links();
  const rows = sessions();
  const recorded = new Set(known?.keys());
  const [capture, maps, database, disk] = await Promise.all([
    scanTree(captureRoot, known ? recorded : null),
    scanTree(path.resolve("public/tiles/osm")),
    databaseUsage(path.resolve(appDbPath)),
    capacity(captureRoot),
  ]);
  const maxed = rows.length > MAX_CAPTURES;
  const stream = activeStream();
  const captures: StorageCapture[] = [];
  const counts = { orphanFiles: capture.orphanFiles, orphanBytes: capture.orphanBytes, missing: 0, incomplete: 0, unsafe: 0 };
  const byModule = modules.map((module) => ({ module, bytes: 0, captures: 0 }));
  let partial = !capture.available || capture.partial || maps.partial || database.partial || disk.totalBytes === null || !known || maxed;
  for (let first = 0; first < Math.min(rows.length, MAX_CAPTURES); first += 8) {
    const batch = rows.slice(first, Math.min(first + 8, MAX_CAPTURES));
    const media = groupFiles(files(batch.map(({ id }) => id)));
    await Promise.all(batch.map(async (row, index) => {
      const checked = await inspect(row, media.get(row.id) ?? [], known);
      const entry = summary(row, checked, stream);
      captures[first + index] = entry;
      if (entry.issue) counts[entry.issue]++;
      if (entry.issue === "unsafe") partial = true;
      const bucket = byModule.find(({ module }) => module === entry.module)!;
      bucket.bytes += entry.bytes;
      bucket.captures++;
    }));
  }
  return {
    sampledAt: Date.now(), ...disk, partial, modules: byModule, captures, issues: counts,
    usage: { wav: capture.wav, iq: capture.iq, other: capture.other, maps: maps.available ? maps.bytes : null, database: database.bytes },
  };
}

type Ticket = { ids: string[]; digest: string; expiresAt: number };
const TTL = 60_000;
const TICKET_LIMIT = 128;
type Runtime = { inventory?: ReturnType<typeof collectInventory>; busy: boolean; tickets: Map<string, Ticket> };
const processScope = globalThis as typeof globalThis & { __hackrfCaptureVault?: Runtime };
const state: Runtime = processScope.__hackrfCaptureVault ??= { busy: false, tickets: new Map() };

export async function readInventory({ page, module, filter }: InventoryQuery): Promise<CaptureStorage> {
  state.inventory ??= collectInventory().finally(() => { delete state.inventory; });
  const data = await state.inventory;
  const selected = data.captures.filter((row) => (!module || module === row.module) && (
    filter === "all" || (filter === "protected" && row.protected) || (filter === "discarded" && row.review === "discarded")
    || (filter === "issues" && row.issue !== null)
  ));
  return { ...data, page, totalCaptures: selected.length, captures: selected.slice((page - 1) * STORAGE_PAGE_SIZE, page * STORAGE_PAGE_SIZE) };
}

function databaseSnapshot(ids: string[]) {
  const rows = sessions(ids);
  if (rows.length !== ids.length || rows.some(({ module }) => !isModule(module))) throw conflict();
  const selected = files(ids);
  // Private DB values never become tickets or archive metadata.
  const digest = createHash("sha256").update(fingerprint(rows, selected)).digest("hex");
  return { rows, selected, digest };
}

async function select(ids: string[], cleanup: boolean) {
  const { rows, selected, digest } = databaseSnapshot(ids);
  const known = links();
  if (!known || selected.length > ids.length * 2) throw conflict();
  // Establish eligibility and sizes for every member before the first digest read.
  const groups = groupFiles(selected);
  const selection = [];
  for (const row of rows) {
    const checked = await inspect(row, groups.get(row.id) ?? [], known);
    const capture = summary(row, checked, activeStream());
    if (!cleanup && !checked.issue && capture.bytes >= MAX_ARCHIVE_BYTES) throw new ArchiveTooLarge();
    if (cleanup && overDigestLimit(checked.media) && !checked.issue) throw new DigestLimitExceeded();
    if (cleanup ? capture.blockedReason : !capture.exportable) throw conflict(capture.blockedReason ?? "Recording cannot be safely exported.");
    selection.push({ capture, media: checked.media });
  }
  const media = selection.flatMap((item) => item.media);
  if (!cleanup && media.reduce((sum, file) => sum + file.size, 0) >= MAX_ARCHIVE_BYTES) throw new ArchiveTooLarge();
  if (!await verifyDigests(media)) throw conflict("Recording checksum or file identity changed. Refresh storage and check the originals.");
  const identity = createHash("sha256").update(digest).update(JSON.stringify(media.map((file) => [file.row.id, file.directory, file.identity]))).digest("hex");
  return { digest, identity, media, selection };
}

function recheck(ids: string[], digest: string, media: Media[], cleanup: boolean) {
  const current = databaseSnapshot(ids);
  if (current.digest !== digest || current.rows.some((row) => writing(row, activeStream()))) throw conflict();
  const known = links();
  if (!known || media.some(({ row }) => !hasExclusiveOwner(known, row))) throw conflict();
  if (cleanup && current.rows.some((row) => row.protected_at_ms !== null || !["pending", "discarded"].includes(row.review))) throw conflict();
}

function saveTicket(ids: string[], digest: string) {
  const now = Date.now();
  for (const [key, value] of state.tickets) if (value.expiresAt <= now) state.tickets.delete(key);
  const oldest = state.tickets.keys().next().value;
  if (state.tickets.size >= TICKET_LIMIT && oldest) state.tickets.delete(oldest);
  const ticket = randomUUID();
  const expiresAt = now + TTL;
  state.tickets.set(ticket, { ids, digest, expiresAt });
  return { ticket, expiresAt, validForMs: TTL };
}

export async function performAction(input: StorageAction): Promise<StorageResult | StoragePreview | CaptureArchive> {
  if (state.busy) throw conflict("Another storage operation is in progress. Try again after it completes.");
  state.busy = true;
  const ids = [...input.ids].sort();
  try {
    if (input.action === "protect") {
      if (!setProtection(ids, input.protected)) throw conflict();
      const affected = new Set(ids);
      for (const [key, pending] of state.tickets) {
        if (pending.ids.some((id) => affected.has(id))) state.tickets.delete(key);
      }
      return { count: ids.length };
    }
    let ticket: Ticket | undefined;
    if (input.action === "delete") {
      ticket = state.tickets.get(input.ticket);
      state.tickets.delete(input.ticket);
      if (!ticket || ticket.expiresAt <= Date.now() || ticket.ids.length !== ids.length || ids.some((id, i) => ticket!.ids[i] !== id)) {
        throw conflict("The cleanup preview expired, was already used, or no longer matches this selection.");
      }
    }
    const { selection, digest, identity, media } = await select(ids, input.action !== "export");
    if (input.action === "export") {
      const validate = () => recheck(ids, digest, media, false);
      validate();
      return makeArchive(selection, validate);
    }
    if (input.action === "preview") {
      recheck(ids, digest, media, true);
      return { ...saveTicket(ids, identity), count: ids.length, bytes: media.reduce((bytes, file) => bytes + file.size, 0), files: media.length };
    }
    if (!ticket || ticket.digest !== identity || ticket.expiresAt <= Date.now()) throw conflict();
    const warning = stagedDelete(media, () => recheck(ids, digest, media, true), () => {
      if (deleteRows(ids) !== ids.length) throw conflict();
    });
    return warning ? { count: ids.length, warning } : { count: ids.length };
  } catch (error) {
    if (error instanceof StorageError) throw error;
    if (error instanceof DigestLimitExceeded) throw conflict(digestLimitMessage);
    if (error instanceof ArchiveTooLarge) throw new StorageError(413, "Capture archive exceeds the 512 MiB limit. Export a smaller selection.");
    if (error instanceof CleanupConflict && error.residue) throw conflict("Cleanup stopped without deleting capture records, but some files could not be restored. Staged files were retained; inspect storage before retrying.");
    throw conflict();
  } finally {
    state.busy = false;
  }
}

// The old per-module Clear button must not bypass the inventory's locks or
// ownership checks. Require the exact same set under the final write lock.
export async function clearActivityEvents(moduleId: AudioCaptureModule): Promise<void> {
  if (state.busy) throw conflict();
  const list = () => sqliteDb.prepare("SELECT id FROM capture_sessions WHERE module=? ORDER BY id LIMIT ?")
    .pluck().all(moduleId, STORAGE_BATCH_LIMIT + 1) as string[];
  const ids = list();
  if (ids.length > STORAGE_BATCH_LIMIT) {
    throw conflict(`Activity not cleared. Select batches of up to ${STORAGE_BATCH_LIMIT} recordings in System Status.`);
  }
  state.busy = true;
  try {
    const checked = ids.length ? await select(ids, true) : null;
    const warning = stagedDelete(checked?.media ?? [], () => {
      if (JSON.stringify(list()) !== JSON.stringify(ids)) throw conflict();
      if (checked) recheck(ids, checked.digest, checked.media, true);
    }, () => {
      if (ids.length && deleteRows(ids) !== ids.length) throw conflict();
      sqliteDb.prepare("DELETE FROM burst_events WHERE module = ?").run(moduleId);
      sqliteDb.prepare("DELETE FROM activity_events WHERE module = ?").run(moduleId);
    });
    if (warning) throw new StorageError(500, warning);
  } catch (error) {
    if (error instanceof StorageError && error.status === 500) throw error;
    if (error instanceof DigestLimitExceeded) throw conflict(`Activity not cleared. ${digestLimitMessage}`);
    if (error instanceof CleanupConflict && error.residue) throw conflict("Staged files retained. Inspect capture storage before retrying.");
    throw conflict("Activity not cleared. Check System Status for protected, shared, active or incomplete captures, or files owned by another account.");
  } finally { state.busy = false; }
}
