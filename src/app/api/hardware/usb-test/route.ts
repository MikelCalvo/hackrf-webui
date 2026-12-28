import { authorizeApiRequest } from "@/server/api/auth";
import { isPayloadTooLarge, jsonMessage, jsonNoStore, noStoreHeaders } from "@/server/api/response";
import { radioSupervisor } from "@/server/radio/supervisor";
import { UsbTestError } from "@/server/usb-performance";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function getId(request: Request): Promise<string | Response> {
  const authFailure = authorizeApiRequest(request, { sensitive: true });
  if (authFailure) return authFailure;
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return jsonMessage("Expected a JSON request.", 415);
  }
  if (isPayloadTooLarge(request, 128)) return jsonMessage("Test request is limited to 128 bytes.", 413);
  const reader = request.body?.getReader();
  if (!reader) return jsonMessage("Invalid test request.");
  let body = "";
  let bytes = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 128) {
        void reader.cancel().catch(() => {});
        return jsonMessage("Test request is limited to 128 bytes.", 413);
      }
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
    const data: unknown = JSON.parse(body);
    if (data && typeof data === "object" && Object.keys(data).length === 1 && "id" in data
      && typeof data.id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(data.id)) return data.id;
  } catch { /* no input is echoed */ }
  return jsonMessage("Invalid test request.");
}

export async function POST(request: Request): Promise<Response> {
  const id = await getId(request);
  if (id instanceof Response) return id;
  try {
    return jsonNoStore(await radioSupervisor.runUsbTest(id, request.signal));
  } catch (error) {
    if (!(error instanceof UsbTestError)) return jsonMessage("RX throughput test failed.", 500);
    const status = { busy: 409, cancelled: 409, unavailable: 503, "insufficient-bandwidth": 503, timeout: 504, failed: 502 }[error.code];
    return jsonNoStore({ code: error.code, message: error.message }, { status });
  }
}

export async function DELETE(request: Request): Promise<Response> {
  const id = await getId(request);
  if (id instanceof Response) return id;
  if (!radioSupervisor.cancelUsbTest(id)) return jsonMessage("No matching RX throughput test is running.", 404);
  return new Response(null, { status: 204, headers: noStoreHeaders() });
}
