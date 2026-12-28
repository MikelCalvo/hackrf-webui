import type { NextRequest } from "next/server";

import { authorizeApiRequest } from "@/server/api/auth";
import { trackReceiverActivity } from "@/server/radio/activity-history";
import { hackrfService } from "@/server/hackrf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const authFailure = authorizeApiRequest(request, { sensitive: true });
  if (authFailure) {
    return authFailure;
  }

  const status = hackrfService.getStatus();
  // Reuse ordinary probes; never poll hardware just to fill the digest.
  trackReceiverActivity((history) => history.observeDevice(status.state));
  return Response.json(status, {
    headers: {
      "Cache-Control": "no-store",
    },
  });
}
