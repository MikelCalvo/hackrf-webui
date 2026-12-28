import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

import { ACTIVITY_MAX_WINDOW_MS, type ReceiverIssueKind } from "@/lib/activity-summary";
import type { RadioSessionModule } from "@/lib/radio-session";
import type { HardwareStatus, ObservedUsbLink } from "@/lib/types";
import { sqliteDb } from "@/server/db/client";
import { normalizeHackrfRuntimeErrorMessage } from "@/server/hackrf-runtime-errors";

export const RECEIVER_COVERAGE_ID = "receiver-activity-v1:coverage";
export const RECEIVER_SPAN_MODE = "receiver-activity-v1:observed";
export const RECEIVER_ISSUE_MODE = "receiver-activity-v1:issue";
export const RECEIVER_USB_MODE = "receiver-activity-v1:usb-link";
const CHECKPOINT_MS = 30_000;
const MAX_SAMPLE_GAP_MS = 3_000;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1_000;

type ReceiverObservation = {
  sessionId: string;
  module: RadioSessionModule;
  active: boolean;
  error: string | null;
};

type Span = { id: string; startedAt: number; observedAt: number; nextCheckpoint: number; confirmed: boolean };

function classifyIssue(error: string): ReceiverIssueKind {
  if (/^HackRF not found\b/i.test(normalizeHackrfRuntimeErrorMessage(error))) return "disconnection";
  if (/\b(?:lost its active stream|stream ended unexpectedly|receiver stream unavailable)\b/i.test(error)) return "stream-loss";
  return "error";
}

// Only this recorder's modes are written or pruned. No stderr, tuning labels,
// frequencies, locations or hardware identifiers go into receiver history.
export function createReceiverActivityHistory(db: Database.Database, now: () => number = Date.now) {
  const insert = db.prepare(`INSERT INTO scan_runs
    (id, module, mode, status, started_at_ms, ended_at_ms, created_at_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`);
  const update = db.prepare("UPDATE scan_runs SET updated_at_ms = ?, ended_at_ms = ? WHERE id = ?");
  const prune = db.prepare("DELETE FROM scan_runs WHERE mode IN (?, ?, ?) AND updated_at_ms < ?");
  const latestUsb = db.prepare(`SELECT status FROM scan_runs WHERE module = ? AND mode = ?
    ORDER BY rowid DESC LIMIT 1`);
  const recordUsb = db.transaction((source: ObservedUsbLink["source"], value: string, at: number) => {
    const latest = latestUsb.get(source, RECEIVER_USB_MODE) as { status: string } | undefined;
    if (latest?.status !== value) insert.run(`receiver-usb:${randomUUID()}`, source, RECEIVER_USB_MODE, value, at, at, at, at);
  }).immediate;
  const sessions = new Map<string, { span: Span | null; error: string | null }>();
  let deviceState: "connected" | "disconnected" | undefined;
  let lastDisconnectAt: number | undefined;
  let covered = false;
  let nextPruneAt = 0;

  function maintain(at: number) {
    if (!covered) {
      insert.run(RECEIVER_COVERAGE_ID, "receiver", "receiver-activity-v1:coverage", "observed", at, at, at, at);
      covered = true;
    }
    if (at >= nextPruneAt) {
      prune.run(RECEIVER_SPAN_MODE, RECEIVER_ISSUE_MODE, RECEIVER_USB_MODE, at - ACTIVITY_MAX_WINDOW_MS);
      nextPruneAt = at + PRUNE_INTERVAL_MS;
    }
  }

  function close(span: Span, at: number) {
    // Never bridge sleep, stalled telemetry or producer restarts with guessed uptime.
    const end = at >= span.observedAt && at - span.observedAt <= MAX_SAMPLE_GAP_MS ? at : span.observedAt;
    update.run(end, end, span.id);
  }

  function recordIssue(module: string, kind: ReceiverIssueKind, at: number) {
    insert.run(`receiver-activity-v1:${randomUUID()}`, module, RECEIVER_ISSUE_MODE, kind, at, at, at, at);
  }

  function observeDisconnection(module: string, at: number) {
    // The hardware probe and a session failure may describe the same loss.
    if (deviceState !== "disconnected" || lastDisconnectAt === undefined || at - lastDisconnectAt > MAX_SAMPLE_GAP_MS) {
      recordIssue(module, "disconnection", at);
      lastDisconnectAt = at;
    }
    deviceState = "disconnected";
  }

  return {
    observeUsbLink({ state, speedMbps, source }: ObservedUsbLink) {
      // Unknown means there was no reliable observation, not a 0 Mb/s link.
      if (state === "unknown") return;
      const at = now();
      maintain(at);
      recordUsb(source, `${state}:${speedMbps ?? ""}`, at);
    },
    observeDevice(state: HardwareStatus["state"]) {
      if ((state !== "connected" && state !== "disconnected") || state === deviceState) return;
      const at = now();
      maintain(at);
      if (state === "disconnected") observeDisconnection("receiver", at);
      else deviceState = state;
    },
    observe({ sessionId, module, active, error }: ReceiverObservation) {
      const at = now();
      maintain(at);
      const session = sessions.get(sessionId) ?? { span: null, error: null };
      sessions.set(sessionId, session);
      const span = session.span;
      if (span && at < span.observedAt) return;
      if (span && (!active || at - span.observedAt > MAX_SAMPLE_GAP_MS)) {
        close(span, at);
        session.span = null;
      }
      if (active) deviceState = "connected";
      if (active && !session.span) {
        const id = `receiver-activity-v1:${randomUUID()}`;
        insert.run(id, module, RECEIVER_SPAN_MODE, "observed", at, null, at, at);
        session.span = { id, startedAt: at, observedAt: at, nextCheckpoint: at + CHECKPOINT_MS, confirmed: false };
      } else if (active && session.span) {
        const live = session.span;
        live.observedAt = at;
        if ((!live.confirmed && at > live.startedAt) || at >= live.nextCheckpoint) {
          update.run(at, null, live.id);
          live.confirmed = true;
          if (at >= live.nextCheckpoint) live.nextCheckpoint = at + CHECKPOINT_MS;
        }
      }
      if (error && error !== session.error) {
        const kind = classifyIssue(error);
        if (kind === "disconnection") observeDisconnection(module, at);
        else recordIssue(module, kind, at);
      }
      session.error = error;
    },
    finish(sessionId: string) {
      const span = sessions.get(sessionId)?.span;
      sessions.delete(sessionId);
      if (span) close(span, now());
    },
  };
}

declare global {
  var __hackrfReceiverActivityHistory: ReturnType<typeof createReceiverActivityHistory> | undefined;
}

let warned = false;

// Next route bundles and the radio supervisor must report to the same recorder.
export function trackReceiverActivity(action: (history: ReturnType<typeof createReceiverActivityHistory>) => void): void {
  try {
    globalThis.__hackrfReceiverActivityHistory ??= createReceiverActivityHistory(sqliteDb);
    action(globalThis.__hackrfReceiverActivityHistory);
  } catch (error) {
    if (!warned) console.error("[radio] Could not record receiver activity:", error);
    warned = true;
  }
}
