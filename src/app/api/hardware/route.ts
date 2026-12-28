import type { NextRequest } from "next/server";

import { authorizeApiRequest } from "@/server/api/auth";
import { radioSupervisor } from "@/server/radio/supervisor";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const authFailure = authorizeApiRequest(request, { sensitive: true });
  if (authFailure) {
    return authFailure;
  }

  const status = radioSupervisor.observeHardware();
  // Clients need availability, not the configured absolute executable path.
  return Response.json({ ...status, binaryPath: status.binaryAvailable ? "hackrf_audio_stream" : "" }, {
    headers: {
      "Cache-Control": "no-store",
    },
  });
}
