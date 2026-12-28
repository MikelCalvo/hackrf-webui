import type { NextRequest } from "next/server";

import { listSigintCaptureSummaries } from "@/server/sigint-store";
import type { SigintAnalysisFilter, SigintCaptureListFilters, SigintReviewStatus } from "@/lib/sigint";
import { warmAnalysisBackfill } from "@/server/analysis-worker";
import { authorizeApiRequest } from "@/server/api/auth";
import { jsonMessage } from "@/server/api/response";
import { parseSigintScope } from "@/lib/sigint-filters";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID_MODULES = new Set(["pmr", "airband", "maritime", "morse"]);
const VALID_REVIEW_STATUS = new Set<SigintReviewStatus>(["pending", "kept", "discarded", "flagged"]);
const VALID_ANALYSIS_FILTERS = new Set<SigintAnalysisFilter>([
  "all",
  "voice",
  "speech",
  "noise",
  "unknown",
  "queued",
  "running",
  "failed",
]);

export async function GET(request: NextRequest): Promise<Response> {
  const authFailure = authorizeApiRequest(request, { sensitive: true });
  if (authFailure) {
    return authFailure;
  }

  const scope = parseSigintScope(request.nextUrl.searchParams);
  if (!scope) return jsonMessage("Invalid capture or saved time window.");
  // Following a report window or a palette result is an archive read, not a request for analysis.
  if (!scope.savedWindow && !scope.captureId) warmAnalysisBackfill();
  const moduleId = request.nextUrl.searchParams.get("module")?.trim() ?? "all";
  const reviewStatus = request.nextUrl.searchParams.get("reviewStatus")?.trim() ?? "all";
  const analysis = request.nextUrl.searchParams.get("analysis")?.trim() ?? "all";
  const rawLimit = Number(request.nextUrl.searchParams.get("limit") ?? "200");
  const rawOffset = Number(request.nextUrl.searchParams.get("offset") ?? "0");

  const filters: SigintCaptureListFilters = {
    ...scope,
    module: VALID_MODULES.has(moduleId) ? (moduleId as SigintCaptureListFilters["module"]) : "all",
    reviewStatus: VALID_REVIEW_STATUS.has(reviewStatus as SigintReviewStatus)
      ? (reviewStatus as SigintReviewStatus)
      : "all",
    analysis: VALID_ANALYSIS_FILTERS.has(analysis as SigintAnalysisFilter)
      ? (analysis as SigintAnalysisFilter)
      : "all",
    hasAudio: request.nextUrl.searchParams.get("hasAudio") === "1",
    hasRawIq: request.nextUrl.searchParams.get("hasRawIq") === "1",
    q: request.nextUrl.searchParams.get("q")?.trim() ?? "",
    limit: rawLimit,
    offset: rawOffset,
  };

  return Response.json(listSigintCaptureSummaries(filters), {
    headers: {
      "Cache-Control": "no-store",
    },
  });
}
