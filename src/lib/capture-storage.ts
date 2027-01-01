import type { AudioCaptureModule } from "@/lib/types";

export type StorageCapture = {
  id: string;
  module: AudioCaptureModule;
  startedAtMs: number;
  freqHz: number | null;
  review: "pending" | "kept" | "flagged" | "discarded";
  protected: boolean; // independent explicit lock
  bytes: number;
  files: number;
  issue: "missing" | "incomplete" | "unsafe" | null;
  exportable: boolean;
  blockedReason: string | null; // null only if eligible for cleanup
};

export type CaptureStorage = {
  sampledAt: number;
  totalBytes: number | null;
  usedBytes: number | null;
  freeBytes: number | null;
  writable: boolean;
  partial: boolean;
  usage: { wav: number; iq: number; other: number; maps: number | null; database: number | null };
  modules: { module: AudioCaptureModule; bytes: number; captures: number }[];
  // Totals over the inventory, not just the current page. Orphans are unlinked media only.
  issues: { orphanFiles: number; orphanBytes: number; missing: number; incomplete: number; unsafe: number };
  captures: StorageCapture[];
  totalCaptures: number;
  page: number; // one based
};

export const STORAGE_PAGE_SIZE = 25;
export const STORAGE_BATCH_LIMIT = 25;
export const STORAGE_ENDPOINT = "/api/runtime/storage";
export type StorageAction =
  | { action: "protect"; ids: string[]; protected: boolean }
  | { action: "export"; ids: string[] }
  | { action: "preview"; ids: string[] }
  | { action: "delete"; ids: string[]; ticket: string };
export type StoragePreview = { ticket: string; bytes: number; files: number; count: number; expiresAt: number; validForMs: number };
export type StorageResult = { count: number; warning?: string };
