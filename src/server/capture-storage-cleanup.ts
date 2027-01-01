import "server-only";

import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, renameSync, rmdirSync, unlinkSync, constants } from "node:fs";
import { randomUUID } from "node:crypto";

import { anchoredDirSync, directoryIdentity, fdPath, fileIdentity, regularMedia, sameMedia } from "@/server/capture-storage-fs";
import type { Media } from "@/server/capture-storage-media";
import { sqliteDb } from "@/server/db/client";

export class CleanupConflict extends Error {
  constructor(public readonly residue: boolean) { super("Recording cleanup could not be completed."); }
}

// A safe rollback must be able to restore a name without replacing a file
// created in the meantime. Verify that contract on every destination before
// moving any original, including on removable filesystems without hard links.
function verifyRollback(directory: number, stage: number) {
  const probe = fdPath(stage, ".probe");
  const target = fdPath(directory, `.vault-check-${randomUUID()}`);
  closeSync(openSync(probe, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600));
  try {
    linkSync(probe, target);
    unlinkSync(target);
  } finally { unlinkSync(probe); }
}

type Staging = { directory: number; stage: number; name: string; moved: Array<{ media: Media; identity: string }> };

/** No awaits under the SQLite write lock. Stage on the original filesystem and commit only the admitted rows. */
export function stagedDelete(media: Media[], admit: () => void, commit: () => void): string | undefined {
  const dirs = new Map<string, Staging>();
  let committed = false;
  let residue = false;
  const perform = sqliteDb.transaction(() => {
    admit();
    // Pin and verify all parents first; no path outside them is used for movements.
    for (const file of media) {
      let group = dirs.get(file.parent);
      if (!group) {
        const directory = anchoredDirSync(file.parent);
        const name = `.vault-stage-${randomUUID()}`;
        let created = false;
        try {
          if (directoryIdentity(fstatSync(directory, { bigint: true })) !== file.directory) throw new CleanupConflict(false);
          mkdirSync(fdPath(directory, name), { mode: 0o700 });
          created = true;
          const stage = openSync(fdPath(directory, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          group = { directory, stage, name, moved: [] };
          dirs.set(file.parent, group);
          verifyRollback(directory, stage);
        } catch (error) {
          if (group) throw error; // The outer finally owns both descriptors.
          if (created) {
            try { rmdirSync(fdPath(directory, name)); } catch { residue = true; }
          }
          closeSync(directory);
          throw error;
        }
      }
      const current = lstatSync(fdPath(group.directory, file.leaf), { bigint: true });
      if (!regularMedia(current) || fileIdentity(current) !== file.identity) throw new CleanupConflict(false);
    }
    for (const file of media) {
      const group = dirs.get(file.parent)!;
      const source = fdPath(group.directory, file.leaf);
      const target = fdPath(group.stage, file.leaf);
      const before = lstatSync(source, { bigint: true });
      if (!regularMedia(before) || fileIdentity(before) !== file.identity) throw new CleanupConflict(false);
      renameSync(source, target);
      // Record the move before any fallible postcondition check so rollback can attempt restoration.
      const moved = { media: file, identity: "" };
      group.moved.push(moved);
      const after = lstatSync(target, { bigint: true });
      if (!regularMedia(after) || !sameMedia(before, after)) throw new CleanupConflict(false);
      moved.identity = fileIdentity(after);
    }
    for (const group of dirs.values()) {
      fsyncSync(group.stage);
      fsyncSync(group.directory);
    }
    for (const group of dirs.values()) {
      for (const { media: file, identity } of group.moved) {
        if (fileIdentity(lstatSync(fdPath(group.stage, file.leaf), { bigint: true })) !== identity) throw new CleanupConflict(false);
      }
    }
    commit();
  });

  try {
    perform.immediate();
    committed = true;
  } catch {
    // Handle below; no SQL rows were committed. Do not overwrite any replacement at the original name.
  } finally {
    for (const group of dirs.values()) {
      try {
        for (const { media: file, identity } of group.moved.reverse()) {
          try {
            const staged = fdPath(group.stage, file.leaf);
            if (!identity || fileIdentity(lstatSync(staged, { bigint: true })) !== identity) { residue = true; continue; }
            if (!committed) linkSync(staged, fdPath(group.directory, file.leaf));
            unlinkSync(staged);
          } catch { residue = true; }
        }
        fsyncSync(group.stage);
        const stage = lstatSync(fdPath(group.directory, group.name), { bigint: true });
        if (directoryIdentity(stage) === directoryIdentity(fstatSync(group.stage, { bigint: true }))) rmdirSync(fdPath(group.directory, group.name));
        else residue = true;
        fsyncSync(group.directory);
      } catch { residue = true; }
      finally {
        closeSync(group.stage);
        closeSync(group.directory);
      }
    }
  }
  if (!committed) throw new CleanupConflict(residue);
  return residue ? "Capture records were removed, but some staged files may remain. No automatic retry will run." : undefined;
}
