import os from "node:os";
import { authorizeApiRequest } from "@/server/api/auth";
import { jsonMessage, jsonNoStore, noStoreHeaders } from "@/server/api/response";
import { hostMetrics } from "@/server/host-metrics";
import { currentAlerts, publicHardware, receiverActivity, recentStatus } from "@/server/system-status";
import { isHackrfSimulatorEnabled } from "@/server/hackrf-simulator";
import { isReplayModeEnabled } from "@/server/replay-feed";
import type { SystemStatus } from "@/lib/system-status";
import pkg from "../../../../../package.json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const denied = authorizeApiRequest(request, { sensitive: true });
  if (denied) return denied;
  try {
    const [{ radioSupervisor }, { hackrfService }, { aisService }, { adsbService }, { sqliteDb }, metrics] = await Promise.all([
      import("@/server/radio/supervisor"), import("@/server/hackrf"), import("@/server/ais"), import("@/server/adsb"),
      import("@/server/db/client"), hostMetrics(),
    ]);
    // Do not call observeHardware(): it may identify an idle radio and write USB history.
    const hardware = hackrfService.getStatus(false);
    const { sessions, listeners } = radioSupervisor.getDebugSnapshot();
    const simulator = isHackrfSimulatorEnabled();
    const sampledAt = Date.now();
    const stream = hardware.usbLink?.state === "disconnected" ? null : hardware.activeStream;
    const sample: Omit<SystemStatus, "alerts"> = {
      sampledAt, version: pkg.version, node: process.version, platform: process.platform, arch: process.arch,
      release: os.release(), ...metrics, simulator, replay: isReplayModeEnabled(),
      hardware: publicHardware(hardware), sessions: sessions.map(s => receiverActivity(s, stream, sampledAt)),
      clients: listeners.reduce((total, entry) => total + entry.listeners, 0),
      ais: aisService.getStatus().state, adsb: adsbService.getStatus().state,
      ...recentStatus(sqliteDb, sampledAt, simulator),
    };
    return jsonNoStore({ ...sample, alerts: currentAlerts(sample) });
  } catch { return jsonMessage("System status unavailable.", 503); }
}

function methodNotAllowed() {
  return new Response(null, { status: 405, headers: noStoreHeaders({ Allow: "GET" }) });
}
export const HEAD = methodNotAllowed;
export const OPTIONS = methodNotAllowed;
