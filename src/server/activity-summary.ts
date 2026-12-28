import type Database from "better-sqlite3";

import {
  ACTIVITY_HOUR_MS,
  ACTIVITY_MAX_WINDOW_MS,
  parseActivityTimestamp,
  type ActivitySummary,
} from "@/lib/activity-summary";
import type { ObservedUsbLink } from "@/lib/types";
import { RECEIVER_COVERAGE_ID, RECEIVER_SPAN_MODE, RECEIVER_ISSUE_MODE, RECEIVER_USB_MODE } from "@/server/radio/activity-history";

export function readActivitySummary(
  db: Database.Database, since: string | null, nowMs = Date.now(),
): ActivitySummary | null {
  const acknowledged = parseActivityTimestamp(since);
  if (since !== null && acknowledged === undefined) return null;
  const lowerBound = Math.max(0, nowMs - ACTIVITY_MAX_WINDOW_MS);
  const fromMs = acknowledged === undefined
    ? Math.max(0, nowMs - 24 * ACTIVITY_HOUR_MS)
    : Math.max(lowerBound, Math.min(acknowledged, nowMs));
  const bounds = { fromMs, toMs: nowMs };

  // A capture is new when its archive row is created, not when reception began.
  // Count archive rows separately from file rows so WAV+IQ doesn't double-count a recording.
  return db.transaction((): ActivitySummary => {
    const captures = db.prepare(`
      WITH saved AS MATERIALIZED (
        SELECT id, freq_hz, burst_event_id FROM capture_sessions WHERE created_at_ms >= @fromMs AND created_at_ms < @toMs
      ), capture_counts AS (
        SELECT count(*) AS total,
          count(*) FILTER (WHERE r.status IS NULL OR r.status NOT IN ('kept', 'discarded', 'flagged')) AS pending,
          count(DISTINCT coalesce(b.freq_hz, s.freq_hz)) AS uniqueFrequencies
        FROM saved s LEFT JOIN capture_reviews r ON r.capture_session_id = s.id
          LEFT JOIN burst_events b ON b.id = s.burst_event_id
      ), file_counts AS (
        SELECT coalesce(sum(f.byte_size), 0) AS bytes,
          count(*) FILTER (WHERE f.byte_size IS NULL) AS unknownFileSizes
        FROM saved s JOIN capture_files f ON f.capture_session_id = s.id
      ) SELECT * FROM capture_counts CROSS JOIN file_counts
    `).get(bounds) as ActivitySummary["captures"];
    const activityByHour = db.prepare(`
      SELECT (started_at_ms / ${ACTIVITY_HOUR_MS}) % 24 AS hour, count(*) AS count
      FROM activity_events WHERE started_at_ms >= @fromMs AND started_at_ms < @toMs
      GROUP BY hour ORDER BY hour
    `).all(bounds) as ActivitySummary["activityByHour"];
    const activityByModule = db.prepare(`
      SELECT module, count(*) AS count FROM activity_events
      WHERE started_at_ms >= @fromMs AND started_at_ms < @toMs
      GROUP BY module ORDER BY count DESC, module LIMIT 16
    `).all(bounds) as ActivitySummary["activityByModule"];
    const coverage = db.prepare("SELECT started_at_ms AS atMs FROM scan_runs WHERE id = ?")
      .get(RECEIVER_COVERAGE_ID) as { atMs: number } | undefined;
    const byModule = db.prepare(`
      SELECT module, sum(min(coalesce(ended_at_ms, updated_at_ms), @toMs) - max(started_at_ms, @fromMs)) AS uptimeMs
      FROM scan_runs WHERE mode = @mode AND started_at_ms < @toMs
        AND coalesce(ended_at_ms, updated_at_ms) > max(started_at_ms, @fromMs)
      GROUP BY module HAVING uptimeMs > 0 ORDER BY uptimeMs DESC, module
    `).all({ ...bounds, mode: RECEIVER_SPAN_MODE }) as ActivitySummary["receiver"]["byModule"];
    const issueBounds = { ...bounds, mode: RECEIVER_ISSUE_MODE };
    const counts = db.prepare(`
      SELECT count(*) FILTER (WHERE status = 'error') AS errors,
        count(*) FILTER (WHERE status = 'disconnection') AS disconnections,
        count(*) FILTER (WHERE status = 'stream-loss') AS streamLosses
      FROM scan_runs WHERE mode = @mode AND started_at_ms >= @fromMs AND started_at_ms < @toMs
    `).get(issueBounds) as Pick<ActivitySummary["receiver"], "errors" | "disconnections" | "streamLosses">;
    const recentIssues = db.prepare(`
      SELECT module, status AS kind, started_at_ms AS atMs FROM scan_runs
      WHERE mode = @mode AND started_at_ms >= @fromMs AND started_at_ms < @toMs
      ORDER BY started_at_ms DESC, id LIMIT 8
    `).all(issueBounds) as ActivitySummary["receiver"]["recentIssues"];
    const usbRows = db.prepare(`SELECT module AS source, status, started_at_ms AS atMs FROM scan_runs
      WHERE mode = @mode AND started_at_ms >= @fromMs AND started_at_ms < @toMs
      ORDER BY started_at_ms DESC, rowid DESC LIMIT 12`).all({ ...bounds, mode: RECEIVER_USB_MODE }) as
      Array<{ source: string; status: string; atMs: number }>;
    const usbLinkTransitions = usbRows.flatMap(({ source, status, atMs }): Array<ObservedUsbLink & { atMs: number }> => {
      if (source !== "usb" && source !== "simulator") return [];
      switch (status) {
        case "high-speed:480": return [{ source, atMs, state: "high-speed", speedMbps: 480 }];
        case "degraded:12": return [{ source, atMs, state: "degraded", speedMbps: 12 }];
        case "degraded:1.5": return [{ source, atMs, state: "degraded", speedMbps: 1.5 }];
        case "disconnected:": return [{ source, atMs, state: "disconnected", speedMbps: null }];
        default: return [];
      }
    });
    return {
      window: bounds,
      windowSource: acknowledged === undefined ? "first-run" : acknowledged < lowerBound ? "limited" : "acknowledged",
      captures, activityByHour, activityByModule,
      receiver: {
        sinceMs: coverage ? Math.max(coverage.atMs, lowerBound) : null,
        uptimeMs: byModule.reduce((total, entry) => total + entry.uptimeMs, 0),
        byModule, ...counts, recentIssues,
        ...(usbLinkTransitions.length > 0 ? { usbLinkTransitions } : {}),
      },
    };
  })();
}
