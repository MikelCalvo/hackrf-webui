import type { NextRequest } from "next/server";
import { PALETTE_QUERY_MAX, type PaletteSearchResponse } from "@/lib/command-palette";
import { authorizeApiRequest } from "@/server/api/auth";
import { searchPaletteCaptures, searchPaletteStations } from "@/server/command-palette";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<Response> {
  const authFailure = authorizeApiRequest(request, { sensitive: true });
  if (authFailure) return authFailure;
  const query = request.nextUrl.searchParams.get("q")?.trim() ?? "";
  const country = request.nextUrl.searchParams.get("country") ?? "";
  const result: PaletteSearchResponse = { stations: [], captures: [] };
  if (query.length >= 2 && query.length <= PALETTE_QUERY_MAX) {
    result.stations = await searchPaletteStations(query, country);
    result.captures = searchPaletteCaptures(query);
  }
  return Response.json(result, { headers: { "Cache-Control": "no-store" } });
}
