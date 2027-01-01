import { STORAGE_BATCH_LIMIT, STORAGE_PAGE_SIZE } from "@/lib/capture-storage";
import type { StorageAction } from "@/lib/capture-storage";
import { authorizeApiRequest } from "@/server/api/auth";
import { jsonMessage, jsonNoStore, noStoreHeaders } from "@/server/api/response";
import { filters, performAction, readInventory, StorageError } from "@/server/capture-storage";
import { isModule } from "@/server/capture-storage-db";
import { validId } from "@/server/capture-storage-media";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_JSON = 8192;

export async function GET(request: Request): Promise<Response> {
  const failure = authorizeApiRequest(request, { sensitive: true });
  if (failure) return failure;
  const query = new URL(request.url).searchParams;
  const moduleId = query.get("module");
  const rawPage = query.get("page") ?? "1";
  const page = Number(rawPage);
  const filter = filters.find((value) => value === (query.get("filter") ?? "all"));
  if (!filter || (moduleId !== null && !isModule(moduleId)) || !/^[1-9]\d*$/.test(rawPage)
    || !Number.isSafeInteger(page) || !Number.isSafeInteger(page * STORAGE_PAGE_SIZE)
    || ["page", "filter", "module"].some((key) => query.getAll(key).length > 1)) return jsonMessage("Invalid storage filters or page.");
  try {
    return jsonNoStore(await readInventory({ page, module: moduleId ?? undefined, filter }));
  } catch {
    return jsonMessage("Capture storage is unavailable.", 503);
  }
}

function parseAction(input: unknown): StorageAction | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { action, ids, protected: locked, ticket } = input as Record<string, unknown>;
  if (!Array.isArray(ids) || !ids.length || ids.length > STORAGE_BATCH_LIMIT || !ids.every(validId) || new Set(ids).size !== ids.length) return null;
  if (action === "preview" || action === "export") return { action, ids };
  if (action === "protect" && typeof locked === "boolean") return { action, ids, protected: locked };
  if (action === "delete" && typeof ticket === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(ticket)) return { action, ids, ticket };
  return null;
}

async function actionFromBody(request: Request): Promise<StorageAction | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return parseAction(JSON.parse(text + decoder.decode()));
      bytes += value.byteLength;
      if (bytes > MAX_JSON) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request): Promise<Response> {
  const failure = authorizeApiRequest(request, { sensitive: true });
  if (failure) return failure;
  const action = await actionFromBody(request);
  if (!action) return jsonMessage("Invalid storage action or selection.");
  try {
    const result = await performAction(action);
    if (result instanceof Uint8Array) return new Response(result, { headers: noStoreHeaders({
      "Content-Type": "application/x-tar", "Content-Disposition": 'attachment; filename="captures.tar"',
      "Content-Length": String(result.byteLength), "X-Content-Type-Options": "nosniff",
    }) });
    return jsonNoStore(result);
  } catch (error) {
    if (error instanceof StorageError) return jsonMessage(error.message, error.status);
    return jsonMessage("Capture storage is unavailable.", 503);
  }
}
