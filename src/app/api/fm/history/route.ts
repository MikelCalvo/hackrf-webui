import { authorizeApiRequest } from "@/server/api/auth";
import { jsonMessage, jsonNoStore, noStoreHeaders } from "@/server/api/response";
import { isFmHistorySiteKey, readFmHistory } from "@/server/fm-history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request): Response {
  const authFailure = authorizeApiRequest(request, { sensitive: true });
  if (authFailure) return authFailure;

  const sites = new URL(request.url).searchParams.getAll("site");
  const siteKey = sites[0] ?? "local";
  if (sites.length > 1 || !isFmHistorySiteKey(siteKey)) return jsonMessage("Invalid FM site key.");
  try {
    return jsonNoStore(readFmHistory(siteKey));
  } catch {
    return jsonMessage("FM history is unavailable.", 500);
  }
}

// Next would otherwise synthesize HEAD from GET and expose automatic OPTIONS.
function methodNotAllowed(): Response {
  return new Response(null, { status: 405, headers: noStoreHeaders({ Allow: "GET" }) });
}

export const HEAD = methodNotAllowed;
export const OPTIONS = methodNotAllowed;
