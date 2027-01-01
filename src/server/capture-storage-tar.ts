import "server-only";

import type { StorageCapture } from "@/lib/capture-storage";
import { anchoredDir, directoryIdentity, fileIdentity, openMedia, regularMedia } from "@/server/capture-storage-fs";
import type { Media } from "@/server/capture-storage-media";

// A whole, validated snapshot before the HTTP response, rather than a stream
// which can discover a changed file after returning a successful status.
export const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const BLOCK = 512;
const padded = (size: number) => Math.ceil(size / BLOCK) * BLOCK;
const octal = (value: number, length: number) => value.toString(8).padStart(length - 1, "0") + "\0";

function header(target: Buffer, offset: number, name: string, size: number) {
  const block = target.subarray(offset, offset + BLOCK);
  block.write(name, 0, 100, "ascii");
  block.write(octal(0o600, 8), 100, 8, "ascii");
  block.write(octal(0, 8), 108, 8, "ascii");
  block.write(octal(0, 8), 116, 8, "ascii");
  block.write(octal(size, 12), 124, 12, "ascii");
  block.write(octal(0, 12), 136, 12, "ascii");
  block.fill(32, 148, 156);
  block.write("0", 156, 1, "ascii");
  block.write("ustar\x0000", 257, 8, "ascii");
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  block.write(checksum.toString(8).padStart(6, "0") + "\x00 ", 148, 8, "ascii");
}

export class ArchiveTooLarge extends Error {}

export async function makeArchive(selection: Array<{ capture: StorageCapture; media: Media[] }>) {
  const members: Array<{ name: string; media: Media }> = [];
  const captures = selection.map(({ capture, media }, index) => ({
    module: capture.module, startedAtMs: capture.startedAtMs, freqHz: capture.freqHz,
    review: capture.review, protected: capture.protected,
    files: media.map((file) => {
      const name = `capture-${index + 1}.${file.ext}`;
      members.push({ name, media: file });
      return { name, kind: file.ext === "wav" ? "audio" : "raw_iq", format: file.ext, bytes: file.size,
        sampleRate: Number.isSafeInteger(file.row.sample_rate) ? file.row.sample_rate : null };
    }),
  }));
  const manifest = Buffer.from(JSON.stringify({ version: 1, captures }, null, 2) + "\n");
  const bytes = members.reduce((sum, member) => sum + BLOCK + padded(member.media.size), BLOCK * 3 + padded(manifest.length));
  if (bytes > MAX_ARCHIVE_BYTES) throw new ArchiveTooLarge();
  const data = new Uint8Array(bytes);
  const archive = Buffer.from(data.buffer);
  header(archive, 0, "manifest.json", manifest.length);
  manifest.copy(archive, BLOCK);
  let offset = BLOCK + padded(manifest.length);
  for (const { name, media } of members) {
    header(archive, offset, name, media.size);
    const directory = await anchoredDir(media.parent);
    try {
      if (directoryIdentity(await directory.stat({ bigint: true })) !== media.directory) throw new Error("Media changed.");
      const handle = await openMedia(directory, media.leaf);
      try {
        const stat = await handle.stat({ bigint: true });
        if (!regularMedia(stat) || fileIdentity(stat) !== media.identity) throw new Error("Media changed.");
        let position = 0;
        while (position < media.size) {
          const { bytesRead } = await handle.read(archive, offset + BLOCK + position, Math.min(256 * 1024, media.size - position), position);
          if (!bytesRead) throw new Error("Media changed.");
          position += bytesRead;
        }
        if (fileIdentity(await handle.stat({ bigint: true })) !== media.identity) throw new Error("Media changed.");
      } finally { await handle.close(); }
    } finally { await directory.close(); }
    offset += BLOCK + padded(media.size);
  }
  return data;
}
