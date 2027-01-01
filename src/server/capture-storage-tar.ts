import "server-only";

import type { StorageCapture } from "@/lib/capture-storage";
import { anchoredDir, directoryIdentity, fileIdentity, openMedia, regularMedia } from "@/server/capture-storage-fs";
import type { Media } from "@/server/capture-storage-media";

// Bound one download without requiring a second copy of an IQ file on disk.
export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
export type CaptureArchive = { stream: ReadableStream<Uint8Array>; byteLength: number };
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

export function makeArchive(selection: Array<{ capture: StorageCapture; media: Media[] }>,
  validate: () => void): CaptureArchive {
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
  const first = Buffer.alloc(BLOCK + padded(manifest.length));
  header(first, 0, "manifest.json", manifest.length);
  manifest.copy(first, BLOCK);

  // Reopen only an admitted file, one at a time. Never send the TAR trailer
  // (or a full Content-Length) after a file or its ownership has changed.
  async function* chunks() {
    yield first;
    for (const { name, media } of members) {
      const directory = await anchoredDir(media.parent);
      try {
        if (directoryIdentity(await directory.stat({ bigint: true })) !== media.directory) throw new Error("Media changed.");
        const handle = await openMedia(directory, media.leaf);
        try {
          const stat = await handle.stat({ bigint: true });
          if (!regularMedia(stat) || fileIdentity(stat) !== media.identity) throw new Error("Media changed.");
          const block = Buffer.alloc(BLOCK);
          header(block, 0, name, media.size);
          yield block;
          for (let position = 0; position < media.size;) {
            const length = Math.min(256 * 1024, media.size - position);
            const part = Buffer.alloc(length);
            const { bytesRead } = await handle.read(part, 0, length, position);
            if (!bytesRead) throw new Error("Media changed.");
            yield part.subarray(0, bytesRead);
            position += bytesRead;
          }
          if (fileIdentity(await handle.stat({ bigint: true })) !== media.identity) throw new Error("Media changed.");
        } finally { await handle.close(); }
      } finally { await directory.close(); }
      if (padded(media.size) !== media.size) yield Buffer.alloc(padded(media.size) - media.size);
    }
    validate();
    yield Buffer.alloc(2 * BLOCK);
  }
  const parts = chunks();
  return { byteLength: bytes, stream: new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const part = await parts.next();
        if (part.done) controller.close();
        else controller.enqueue(part.value);
      } catch {
        await parts.return();
        controller.error(new Error("Recording changed or could not be exported."));
      }
    },
    async cancel() { await parts.return(); },
  }) };
}
