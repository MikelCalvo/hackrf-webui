import { isSavedCaptureWindow, parseActivityTimestamp, type SavedCaptureWindow } from "@/lib/activity-summary";
import type {
  SigintAnalysisFilter,
  SigintCaptureListFilters,
  SigintCaptureSummary,
} from "@/lib/sigint";

export type SigintFilterViewId =
  | "unreviewed-voice"
  | "flagged-high"
  | "failed-ai"
  | "wav-only"
  | "raw-iq";

export type SigintFilterChip = {
  id: "query" | "reviewStatus" | "analysis" | "hasAudio" | "hasRawIq" | "savedWindow" | "captureId";
  label: string;
  clear: (filters: SigintCaptureListFilters) => SigintCaptureListFilters;
};

function validCaptureId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

export function parseSigintScope(params: Pick<URLSearchParams, "getAll">): {
  savedWindow?: SavedCaptureWindow;
  captureId?: string;
} | null {
  const from = params.getAll("savedFrom");
  const to = params.getAll("savedBefore");
  const ids = params.getAll("capture");
  const captureId = ids[0];
  if (ids.length > 1 || (ids.length === 1 && !validCaptureId(captureId))) return null;
  const scope = captureId ? { captureId } : {};
  if (!from.length && !to.length) return scope;
  if (from.length !== 1 || to.length !== 1) return null;
  const savedWindow = { fromMs: parseActivityTimestamp(from[0]), toMs: parseActivityTimestamp(to[0]) };
  return isSavedCaptureWindow(savedWindow) ? { ...scope, savedWindow } : null;
}

export function formatSigintSavedWindow(window: SavedCaptureWindow): string {
  const format = (at: number) => new Date(at).toISOString().replace("T", " ").replace(/Z$/, "");
  return `${format(window.fromMs)} → ${format(window.toMs)} UTC`;
}

export type SigintFilterOptionCounts = {
  reviewStatus: Record<SigintCaptureListFilters["reviewStatus"], number>;
  analysis: Record<SigintAnalysisFilter, number>;
  media: {
    audio: number;
    rawIq: number;
  };
};

export function emptySigintFilterOptions(): SigintFilterOptionCounts {
  return {
    reviewStatus: { all: 0, pending: 0, kept: 0, flagged: 0, discarded: 0 },
    analysis: { all: 0, voice: 0, speech: 0, noise: 0, unknown: 0, queued: 0, running: 0, failed: 0 },
    media: { audio: 0, rawIq: 0 },
  };
}

export type SigintSavedFilterView = {
  id: string;
  name: string;
  filters: SigintCaptureListFilters;
};

export function serializeSigintSavedViews(views: SigintSavedFilterView[]): string {
  return JSON.stringify(views);
}

export function deserializeSigintSavedViews(raw: string | null): SigintSavedFilterView[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const candidate = item as Partial<SigintSavedFilterView>;
      const filters = candidate.filters as Partial<SigintCaptureListFilters> | undefined;
      if (!candidate.id || typeof candidate.id !== "string" || !candidate.name || typeof candidate.name !== "string" || !filters) return [];
      if (filters.savedWindow !== undefined && !isSavedCaptureWindow(filters.savedWindow)) return [];
      if (filters.captureId !== undefined && !validCaptureId(filters.captureId)) return [];
      const reviewStatus = filters.reviewStatus;
      const analysis = filters.analysis;
      if (!(["all", "pending", "kept", "flagged", "discarded"] as unknown[]).includes(reviewStatus)
        || !(["all", "voice", "speech", "unknown", "noise", "queued", "running", "failed"] as unknown[]).includes(analysis)) return [];
      return [{
        id: candidate.id,
        name: candidate.name.slice(0, 48),
        filters: {
          module: "all",
          reviewStatus: reviewStatus as SigintCaptureListFilters["reviewStatus"],
          analysis: analysis as SigintAnalysisFilter,
          hasAudio: filters.hasAudio === true,
          hasRawIq: filters.hasRawIq === true,
          q: typeof filters.q === "string" ? filters.q.slice(0, 120) : "",
          limit: typeof filters.limit === "number" && filters.limit >= 1 && filters.limit <= 1_000 ? filters.limit : 200,
          ...(filters.savedWindow ? { savedWindow: filters.savedWindow } : {}),
          ...(filters.captureId ? { captureId: filters.captureId } : {}),
        },
      }];
    });
  } catch {
    return [];
  }
}

export const BUILTIN_SIGINT_FILTER_VIEWS: Array<{
  id: SigintFilterViewId;
  label: string;
  description: string;
}> = [
  { id: "unreviewed-voice", label: "Unreviewed voice", description: "Pending captures with VAD-positive speech" },
  { id: "flagged-high", label: "Flagged", description: "Captures marked for follow-up" },
  { id: "failed-ai", label: "Failed AI", description: "Analysis jobs that need attention" },
  { id: "wav-only", label: "WAV only", description: "Captures with playable audio" },
  { id: "raw-iq", label: "Raw IQ", description: "Captures with original IQ evidence" },
];

export function hasActiveSigintCaptureFilters(filters: SigintCaptureListFilters): boolean {
  return !!filters.savedWindow || !!filters.captureId || filters.reviewStatus !== "all"
    || filters.analysis !== "all"
    || filters.hasAudio
    || filters.hasRawIq
    || filters.q.trim().length > 0;
}

export function resetSigintCaptureFilters(
  filters: SigintCaptureListFilters,
): SigintCaptureListFilters {
  return {
    module: "all",
    reviewStatus: "all",
    analysis: "all",
    hasAudio: false,
    hasRawIq: false,
    q: "",
    limit: filters.limit,
  };
}

export function applySigintFilterView(
  filters: SigintCaptureListFilters,
  viewId: SigintFilterViewId,
): SigintCaptureListFilters {
  const next = resetSigintCaptureFilters(filters);
  switch (viewId) {
    case "unreviewed-voice":
      return { ...next, reviewStatus: "pending", analysis: "voice" };
    case "flagged-high":
      return { ...next, reviewStatus: "flagged" };
    case "failed-ai":
      return { ...next, analysis: "failed" };
    case "wav-only":
      return { ...next, hasAudio: true };
    case "raw-iq":
      return { ...next, hasRawIq: true };
  }
}

export function buildSigintFilterChips(filters: SigintCaptureListFilters): SigintFilterChip[] {
  const chips: SigintFilterChip[] = [];
  if (filters.savedWindow) chips.push({
    id: "savedWindow",
    label: `Saved: ${formatSigintSavedWindow(filters.savedWindow)}`,
    clear: (current) => ({ ...current, savedWindow: undefined }),
  });
  if (filters.captureId) chips.push({
    id: "captureId",
    label: "Linked capture",
    clear: (current) => ({ ...current, captureId: undefined }),
  });
  if (filters.q.trim()) {
    chips.push({
      id: "query",
      label: `Search: ${filters.q.trim()}`,
      clear: (current) => ({ ...current, q: "" }),
    });
  }
  if (filters.reviewStatus !== "all") {
    chips.push({
      id: "reviewStatus",
      label: filters.reviewStatus,
      clear: (current) => ({ ...current, reviewStatus: "all" }),
    });
  }

  if (filters.analysis !== "all") {
    chips.push({
      id: "analysis",
      label: filters.analysis === "unknown" ? "Unclear" : filters.analysis,
      clear: (current) => ({ ...current, analysis: "all" }),
    });
  }
  if (filters.hasAudio) {
    chips.push({
      id: "hasAudio",
      label: "WAV",
      clear: (current) => ({ ...current, hasAudio: false }),
    });
  }
  if (filters.hasRawIq) {
    chips.push({
      id: "hasRawIq",
      label: "Raw IQ",
      clear: (current) => ({ ...current, hasRawIq: false }),
    });
  }
  return chips;
}

export function matchesSigintCaptureFilters(
  item: SigintCaptureSummary,
  filters: SigintCaptureListFilters,
): boolean {
  if (filters.captureId && item.id !== filters.captureId) return false;
  if (filters.savedWindow && (item.savedAtMs === undefined
    || item.savedAtMs < filters.savedWindow.fromMs || item.savedAtMs >= filters.savedWindow.toMs)) return false;
  if (filters.module !== "all" && item.module !== filters.module) {
    return false;
  }
  if (filters.reviewStatus !== "all" && item.reviewStatus !== filters.reviewStatus) {
    return false;
  }
  if (filters.analysis !== "all") {
    if (filters.analysis === "queued" || filters.analysis === "running" || filters.analysis === "failed") {
      if (item.analysisSummary.status !== filters.analysis) {
        return false;
      }
    } else if (filters.analysis === "voice") {
      if (item.analysisSummary.status !== "completed" || item.analysisSummary.voiceDetected !== true) {
        return false;
      }
    } else if (
      item.analysisSummary.status !== "completed"
      || item.analysisSummary.classification !== filters.analysis
    ) {
      return false;
    }
  }
  if (filters.hasAudio && !item.audioCapture) {
    return false;
  }
  if (filters.hasRawIq && !item.rawIqCapture) {
    return false;
  }
  return true;
}

function countMatching(
  items: SigintCaptureSummary[],
  filters: SigintCaptureListFilters,
): number {
  return items.filter((item) => matchesSigintCaptureFilters(item, filters)).length;
}

export function countSigintFilterOptions(
  items: SigintCaptureSummary[],
  filters: SigintCaptureListFilters,
): SigintFilterOptionCounts {
  const reviewBase = { ...filters, reviewStatus: "all" as const };
  const analysisBase = { ...filters, analysis: "all" as const };
  const audioBase = { ...filters, hasAudio: false };
  const rawIqBase = { ...filters, hasRawIq: false };
  const reviewStatuses: SigintCaptureListFilters["reviewStatus"][] = ["all", "pending", "kept", "flagged", "discarded"];
  const analyses: SigintAnalysisFilter[] = ["all", "voice", "speech", "unknown", "noise", "queued", "running", "failed"];

  return {
    reviewStatus: Object.fromEntries(reviewStatuses.map((value) => [
      value,
      countMatching(items, { ...reviewBase, reviewStatus: value }),
    ])) as SigintFilterOptionCounts["reviewStatus"],
    analysis: Object.fromEntries(analyses.map((value) => [
      value,
      countMatching(items, { ...analysisBase, analysis: value }),
    ])) as SigintFilterOptionCounts["analysis"],
    media: {
      audio: countMatching(items, { ...audioBase, hasAudio: true }),
      rawIq: countMatching(items, { ...rawIqBase, hasRawIq: true }),
    },
  };
}

export function nextVisibleCaptureId(
  items: SigintCaptureSummary[],
  selectedId: string,
): string {
  const selectedIndex = items.findIndex((item) => item.id === selectedId);
  if (selectedIndex < 0) {
    return items[0]?.id ?? "";
  }
  return items[selectedIndex + 1]?.id ?? items[selectedIndex - 1]?.id ?? "";
}
