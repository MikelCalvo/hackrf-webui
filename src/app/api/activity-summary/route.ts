import type { NextRequest } from "next/server";

import { readActivitySummary } from "@/server/activity-summary";
import { authorizeApiRequest } from "@/server/api/auth";
import { jsonMessage, jsonNoStore } from "@/server/api/response";
import { sqliteDb } from "@/server/db/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<Response> {
  const authFailure = authorizeApiRequest(request, { sensitive: true });
  if (authFailure) return authFailure;

  const since = request.nextUrl.searchParams.getAll("since");
  if (since.length > 1) return jsonMessage("Invalid acknowledgement timestamp.");
  try {
    const summary = readActivitySummary(sqliteDb, since[0] ?? null);
    return summary ? jsonNoStore(summary) : jsonMessage("Invalid acknowledgement timestamp.");
  } catch (error) {
    console.error("[activity] Could not read summary:", error);
    return jsonMessage("Activity summary is unavailable.", 503);
  }
}
