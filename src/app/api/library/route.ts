import { LIBRARY_FILE_MAX_BYTES } from "@/lib/station-library";
import { authorizeApiRequest } from "@/server/api/auth";
import { isPayloadTooLarge, jsonMessage, jsonNoStore } from "@/server/api/response";
import { exportLibrary, mutateLibrary, readLibrary, StationLibraryError } from "@/server/station-library";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BYTES = LIBRARY_FILE_MAX_BYTES;

function failure(error: unknown): Response {
  if (error instanceof StationLibraryError) return jsonMessage(error.message, error.status);
  console.error("[station library] Request failed", error);
  return jsonMessage("Station library unavailable. Try again.", 500);
}

export function GET(request: Request): Response {
  const auth = authorizeApiRequest(request, { sensitive: true });
  if (auth) return auth;
  try {
    if (new URL(request.url).searchParams.get("export") === "1") {
      return jsonNoStore(exportLibrary(), { headers: { "Content-Disposition": 'attachment; filename="station-library.json"' } });
    }
    return jsonNoStore(readLibrary());
  } catch (error) { return failure(error); }
}

async function readOperation(request: Request): Promise<unknown> {
  const tooLarge = () => new StationLibraryError(`Station library upload exceeds ${MAX_BYTES} bytes.`, 413);
  if (isPayloadTooLarge(request, MAX_BYTES)) throw tooLarge();
  if (!request.body) throw new StationLibraryError("Invalid JSON payload.");
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    if (error instanceof StationLibraryError) throw error;
    throw new StationLibraryError("Invalid JSON payload.");
  } finally { reader.releaseLock(); }
}

export async function POST(request: Request): Promise<Response> {
  const auth = authorizeApiRequest(request, { sensitive: true });
  if (auth) return auth;
  try { return jsonNoStore(mutateLibrary(await readOperation(request))); }
  catch (error) { return failure(error); }
}
