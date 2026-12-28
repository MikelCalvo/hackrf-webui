import type { ObservedUsbLink } from "@/lib/types";

export type SavedCaptureWindow = { fromMs: number; toMs: number };

export const ACTIVITY_HOUR_MS = 60 * 60 * 1_000;
export const ACTIVITY_MAX_WINDOW_MS = 30 * 24 * ACTIVITY_HOUR_MS;
const MAX_DATE_MS = 8_640_000_000_000_000;

export function isActivityTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE_MS;
}

export function parseActivityTimestamp(value: string | null): number | undefined {
  if (value === null || !/^\d{1,16}$/.test(value)) return undefined;
  const parsed = Number(value);
  return isActivityTimestamp(parsed) ? parsed : undefined;
}

export function isSavedCaptureWindow(value: unknown): value is SavedCaptureWindow {
  if (typeof value !== "object" || !value || !("fromMs" in value) || !("toMs" in value)) return false;
  return isActivityTimestamp(value.fromMs) && isActivityTimestamp(value.toMs) && value.fromMs <= value.toMs;
}

export type ReceiverIssueKind = "error" | "disconnection" | "stream-loss";
export type ActivitySummary = {
  window: SavedCaptureWindow;
  windowSource: "first-run" | "acknowledged" | "limited";
  captures: { total: number; pending: number; uniqueFrequencies: number; bytes: number; unknownFileSizes: number };
  activityByHour: Array<{ hour: number; count: number }>;
  activityByModule: Array<{ module: string; count: number }>;
  receiver: {
    sinceMs: number | null;
    uptimeMs: number;
    byModule: Array<{ module: string; uptimeMs: number }>;
    errors: number;
    disconnections: number;
    streamLosses: number;
    recentIssues: Array<{ module: string; kind: ReceiverIssueKind; atMs: number }>;
    usbLinkTransitions?: Array<ObservedUsbLink & { atMs: number }>;
  };
};

export function activityCaptureHref(window: SavedCaptureWindow, pending = false): string {
  const params = new URLSearchParams({ savedFrom: String(window.fromMs), savedBefore: String(window.toMs) });
  if (pending) params.set("reviewStatus", "pending");
  return `/sigint?${params}`;
}
