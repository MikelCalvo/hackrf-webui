import "server-only";

import { constants, closeSync, openSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { access, lstat, open, opendir, statfs } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

export const captureRoot = path.resolve(process.env.HACKRF_WEBUI_CAPTURE_ROOT?.trim() || "data/captures");
const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const MAX_ENTRIES = 50_000;
const SINGLE_LINK = BigInt(1);

export function fdPath(fd: number, name: string): string {
  // Linux dirfd anchoring: never follow any configurable ancestor by pathname.
  return `/proc/self/fd/${fd}/${name}`;
}

export function missing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export function safeRelative(value: string): boolean {
  return value.length > 0 && value.length <= 1024 && !/[\\\x00-\x1f\x7f]/u.test(value)
    && value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

export async function anchoredDir(absolute: string): Promise<FileHandle> {
  let current = await open("/", DIRECTORY);
  try {
    for (const component of absolute.split("/").filter(Boolean)) {
      const next = await open(fdPath(current.fd, component), DIRECTORY);
      await current.close();
      current = next;
    }
    return current;
  } catch (error) {
    await current.close();
    throw error;
  }
}

export function anchoredDirSync(absolute: string): number {
  let current = openSync("/", DIRECTORY);
  try {
    for (const component of absolute.split("/").filter(Boolean)) {
      const next = openSync(fdPath(current, component), DIRECTORY);
      closeSync(current);
      current = next;
    }
    return current;
  } catch (error) {
    closeSync(current);
    throw error;
  }
}

export const fileIdentity = (stat: BigIntStats) =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.nlink}`;
export const directoryIdentity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}`;
export const sameMedia = (left: BigIntStats, right: BigIntStats) =>
  left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs;
export const regularMedia = (stat: BigIntStats) => stat.isFile() && stat.nlink === SINGLE_LINK && Number.isSafeInteger(Number(stat.size));

export async function openMedia(parent: FileHandle, leaf: string): Promise<FileHandle> {
  const name = fdPath(parent.fd, leaf);
  // Check before opening (e.g. device nodes), then check the descriptor as well.
  if (!regularMedia(await lstat(name, { bigint: true }))) throw new Error("Unsafe media file.");
  return open(name, FILE);
}

export type TreeUsage = {
  available: boolean;
  partial: boolean;
  bytes: number;
  wav: number;
  iq: number;
  other: number;
  orphanFiles: number;
  orphanBytes: number;
};

export async function scanTree(root: string, linked?: ReadonlySet<string> | null): Promise<TreeUsage> {
  const result: TreeUsage = { available: false, partial: false, bytes: 0, wav: 0, iq: 0, other: 0, orphanFiles: 0, orphanBytes: 0 };
  let entries = 0;
  const seen = new Set<string>();
  async function visit(dir: FileHandle, prefix: string, depth: number) {
    if (depth > 20 || entries >= MAX_ENTRIES) {
      result.partial = true;
      return;
    }
    const stream = await opendir(fdPath(dir.fd, "."));
    for await (const entry of stream) {
      if (++entries > MAX_ENTRIES) {
        result.partial = true;
        break;
      }
      const relative = `${prefix}${entry.name}`;
      const location = fdPath(dir.fd, entry.name);
      try {
        const stat = await lstat(location, { bigint: true });
        if (stat.isDirectory()) {
          const child = await open(location, DIRECTORY);
          try { await visit(child, `${relative}/`, depth + 1); } finally { await child.close(); }
        } else if (stat.isFile() && Number.isSafeInteger(Number(stat.size))) {
          if (stat.nlink !== SINGLE_LINK) {
            result.partial = true;
            const identity = directoryIdentity(stat);
            if (seen.has(identity)) continue;
            seen.add(identity);
          }
          const size = Number(stat.size);
          const category = /\.wav$/i.test(entry.name) ? "wav" : /\.cs8$/i.test(entry.name) ? "iq" : "other";
          result[category] += size;
          result.bytes += size;
          // Quarantined files after a failed cleanup are never counted as freeable orphans.
          if (linked && stat.nlink === SINGLE_LINK && category !== "other" && !relative.includes("/.vault-stage-") && !linked.has(relative)) {
            result.orphanFiles++;
            result.orphanBytes += size;
          }
        } else {
          result.partial = true;
        }
      } catch {
        result.partial = true;
      }
    }
  }
  try {
    const dir = await anchoredDir(root);
    result.available = true;
    try { await visit(dir, "", 0); } finally { await dir.close(); }
  } catch (error) {
    result.partial ||= !missing(error) || result.available;
  }
  return result;
}

export async function capacity(root: string) {
  const value = { totalBytes: null as number | null, freeBytes: null as number | null, writable: false };
  try {
    const handle = await anchoredDir(root);
    try {
      const anchored = fdPath(handle.fd, ".");
      const stats = await statfs(anchored, { bigint: true });
      const total = Number(stats.blocks * stats.bsize);
      const free = Number(stats.bavail * stats.bsize);
      if (Number.isSafeInteger(total) && Number.isSafeInteger(free)) {
        value.totalBytes = total;
        value.freeBytes = free;
      }
      await access(anchored, constants.W_OK | constants.X_OK);
      value.writable = true;
    } finally { await handle.close(); }
  } catch { /* Missing, inaccessible or not writable. */ }
  return value;
}

export async function databaseUsage(dbPath: string) {
  let bytes = 0;
  let partial = false;
  let available = false;
  try {
    const parent = await anchoredDir(path.dirname(dbPath));
    try {
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        try {
          const stat = await lstat(fdPath(parent.fd, path.basename(dbPath) + suffix));
          if (!stat.isFile() || !Number.isSafeInteger(stat.size)) partial = true;
          else {
            available ||= suffix === "";
            bytes += stat.size;
          }
        } catch (error) {
          partial ||= suffix === "" || !missing(error);
        }
      }
    } finally { await parent.close(); }
  } catch {
    partial = true;
  }
  return { bytes: available ? bytes : null, partial };
}
