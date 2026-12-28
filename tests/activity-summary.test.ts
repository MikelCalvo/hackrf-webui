import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import Module from "node:module";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { NextRequest } from "next/server";
import { deserializeSigintSavedViews, serializeSigintSavedViews } from "@/lib/sigint-filters";

// The actual route/store are exercised against a new, application-migrated SQLite DB.
type Loader = (request: string, parent: unknown, isMain: boolean) => unknown;
const moduleLoader = Module as typeof Module & { _load: Loader };
const load = moduleLoader._load;
moduleLoader._load = function (request, parent, isMain) {
  return request === "server-only" ? {} : load.call(this, request, parent, isMain);
};
const dir = mkdtempSync(path.join(process.cwd(), ".hermes", "activity-test-"));
process.env.HACKRF_WEBUI_DB_PATH = path.join(dir, "activity.sqlite");
process.env.HACKRF_WEBUI_CAPTURE_ROOT = path.join(dir, "captures");
process.env.HACKRF_WEBUI_SKIP_AI = "1";
process.env.NEXT_PUBLIC_HACKRF_WEBUI_TOKEN = "";
process.env.HACKRF_WEBUI_TOKEN = "disposable-activity-test-token";
after(() => rmSync(dir, { recursive: true, force: true }));

const now = Date.UTC(2026, 8, 2, 12, 0, 0);
const hour = 3_600_000;
const from = now - 2 * hour;
const window = { fromMs: from, toMs: now };
const token = { Authorization: "Bearer disposable-activity-test-token" };
const request = (url: string, headers?: HeadersInit): NextRequest => new NextRequest(`http://127.0.0.1${url}`, { headers });

async function activityRoute() {
  assert.ok(existsSync("src/app/api/activity-summary/route.ts"), "activity summary endpoint exists");
  return import("@/app/api/activity-summary/route");
}

function seed(db: Database.Database): void {
  const capture = db.prepare(`INSERT INTO capture_sessions
    (id, module, reason, status, started_at_ms, freq_hz, created_at_ms, updated_at_ms)
    VALUES (?, ?, 'activity', 'saved', ?, ?, ?, ?)`);
  const file = db.prepare(`INSERT INTO capture_files
    (id, capture_session_id, kind, format, relative_path, byte_size, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const event = db.prepare(`INSERT INTO activity_events
    (id, module, mode, label, freq_hz, started_at_ms, ended_at_ms, created_at_ms)
    VALUES (?, ?, 'scan', 'Fixture', 100, ?, ?, ?)`);
  capture.run("prior", "pmr", from - 4, 444, from - 1, from - 1);
  capture.run("boundary", "pmr", from - 100, 100, from, from);
  capture.run("repeat", "pmr", from + 20, 100, from + 20, from + 20);
  capture.run("later", "airband", now - 1, 200, now - 1, now - 1);
  capture.run("upper", "pmr", now, 300, now, now);
  file.run("audio", "boundary", "audio", "wav", "audio.wav", 123, from);
  file.run("iq", "boundary", "raw_iq", "cs8", "audio.cs8", 456, from);
  file.run("unknown-size", "later", "audio", "wav", "unknown.wav", null, now - 1);
  file.run("outside", "prior", "raw_iq", "cs8", "outside.cs8", 999, from - 1);
  db.prepare(`INSERT INTO capture_reviews (capture_session_id, status, priority, created_at_ms, updated_at_ms)
    VALUES ('repeat', 'kept', 'normal', ?, ?)`).run(from, from);
  event.run("previous-event", "pmr", from - 1, from - 1, from - 1);
  event.run("boundary-event", "pmr", from, from, from);
  event.run("later-event", "pmr", now - 1, now - 1, now - 1);
  event.run("another-module", "airband", now - 1, now - 1, now - 1);
  event.run("upper-event", "pmr", now, now, now);
}

test("digest requires request-header authorization and is never cached", async (t) => {
  t.mock.method(Date, "now", () => now);
  const { GET } = await activityRoute();
  for (const [headers, suffix, status] of [
    [undefined, "", 401], [undefined, "?apiToken=disposable-activity-test-token", 401],
    [{ Authorization: "Bearer incorrect" }, "", 403], [token, "?since=invalid", 400],
    [token, "?since=0&since=1", 400],
    [token, "", 200],
  ] as const) {
    const response = await GET(request(`/api/activity-summary${suffix}`, headers));
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});

test("SQL counts each saved capture once, includes both files, and shares exact bounds with the SIGINT queue", async (t) => {
  t.mock.method(Date, "now", () => now);
  const { GET } = await activityRoute();
  const { sqliteDb } = await import("@/server/db/client");
  seed(sqliteDb);
  const response = await GET(request(`/api/activity-summary?since=${from}`, token));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.window, window);
  assert.equal(body.windowSource, "acknowledged");
  assert.deepEqual(body.captures, { total: 3, pending: 2, uniqueFrequencies: 2, bytes: 579, unknownFileSizes: 1 });
  assert.deepEqual(body.activityByModule, [{ module: "pmr", count: 2 }, { module: "airband", count: 1 }]);
  assert.deepEqual(body.activityByHour, [{ hour: 10, count: 1 }, { hour: 11, count: 2 }]);
  assert.deepEqual(body.receiver, { sinceMs: null, uptimeMs: 0, byModule: [], errors: 0, disconnections: 0, streamLosses: 0, recentIssues: [] });

  const { GET: list } = await import("@/app/api/sigint/captures/route");
  const pending = await list(request(`/api/sigint/captures?savedFrom=${from}&savedBefore=${now}&reviewStatus=pending`, token));
  assert.equal(pending.status, 200);
  const payload = await pending.json();
  assert.deepEqual(payload.items.map((row: { id: string }) => row.id), ["later", "boundary"]);
  assert.equal(payload.counts.total, body.captures.pending);
  for (const invalid of [`savedFrom=${from}`, `savedFrom=${now}&savedBefore=${from}`, `savedFrom=${from}&savedFrom=0&savedBefore=${now}`, "capture="]) {
    assert.equal((await list(request(`/api/sigint/captures?${invalid}`, token))).status, 400);
  }
  const exact = await list(request("/api/sigint/captures?capture=prior", token));
  assert.deepEqual((await exact.json()).items.map((row: { id: string }) => row.id), ["prior"]);
});

test("window defaults to 24h and long absences disclose the 30-day cap", async (t) => {
  t.mock.method(Date, "now", () => now);
  const { GET } = await activityRoute();
  const first = await (await GET(request("/api/activity-summary", token))).json();
  assert.deepEqual(first.window, { fromMs: now - 24 * hour, toMs: now });
  assert.equal(first.windowSource, "first-run");
  const capped = await (await GET(request("/api/activity-summary?since=0", token))).json();
  assert.deepEqual(capped.window, { fromMs: now - 30 * 24 * hour, toMs: now });
  assert.equal(capped.windowSource, "limited");
  const future = await (await GET(request(`/api/activity-summary?since=${now + 5_000}`, token))).json();
  assert.deepEqual(future.window, { fromMs: now, toMs: now });
});

test("receiver checkpoints survive loss of the producer without attributing the unobserved gap", async () => {
  assert.ok(existsSync("src/server/radio/activity-history.ts"), "receiver history recorder exists");
  const { createReceiverActivityHistory } = await import("@/server/radio/activity-history");
  const { readActivitySummary } = await import("@/server/activity-summary");
  const { sqliteDb } = await import("@/server/db/client");
  let at = from - 1_000;
  const history = createReceiverActivityHistory(sqliteDb, () => at);
  const active = { sessionId: "fm-fixture", module: "fm", active: true, error: null } as const;
  history.observe(active);
  for (let second = 0; second <= 32; second++) {
    at = from + second * 1_000;
    history.observe(active);
  }
  at = from + 33_000;
  history.observe({ ...active, active: false, error: "HackRF not found. Connect the device over USB and try again." });
  at += 100;
  history.observe({ ...active, active: false, error: "HackRF not found. Connect the device over USB and try again." });
  history.finish(active.sessionId);
  at = from + 45_000;
  const anotherProcess = createReceiverActivityHistory(sqliteDb, () => at);
  anotherProcess.observe({ ...active, sessionId: "fm-crashed" });
  for (let second = 46; second <= 78; second++) {
    at = from + second * 1_000;
    anotherProcess.observe({ ...active, sessionId: "fm-crashed" });
  }
  const result = readActivitySummary(sqliteDb, String(from), now)?.receiver;
  assert.ok(result);
  assert.equal(result.sinceMs, from - 1_000);
  assert.equal(result.uptimeMs, 63_000); // 33s observed before disconnect + 30s persisted before crash.
  assert.deepEqual(result.byModule, [{ module: "fm", uptimeMs: 63_000 }]);
  assert.equal(result.errors, 0);
  assert.equal(result.disconnections, 1);
  assert.equal(result.streamLosses, 0);
  assert.deepEqual(result.recentIssues, [{ module: "fm", kind: "disconnection", atMs: from + 33_000 }]);
});

test("hardware observations coalesce repeated disconnect checks, ignore unknown state, and add no uptime", async () => {
  const { createReceiverActivityHistory } = await import("@/server/radio/activity-history");
  const { readActivitySummary } = await import("@/server/activity-summary");
  const { sqliteDb } = await import("@/server/db/client");
  let at = from + 100_000;
  const history = createReceiverActivityHistory(sqliteDb, () => at);
  history.observeDevice("connected");
  at += 100;
  history.observeDevice("disconnected");
  at += 100;
  history.observeDevice("disconnected");
  history.observeDevice("cli-missing");
  history.observeDevice("disconnected");
  at += 100;
  history.observeDevice("connected");
  at += 100;
  history.observeDevice("disconnected");
  const result = readActivitySummary(sqliteDb, String(from + 100_000), now)?.receiver;
  assert.equal(result?.uptimeMs, 0);
  assert.equal(result?.disconnections, 2);
  assert.deepEqual(result?.recentIssues.map((issue) => [issue.module, issue.kind]), [
    ["receiver", "disconnection"], ["receiver", "disconnection"],
  ]);
});

test("linked archive reads never wake the worker or queue jobs, even with AI enabled", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sqliteDb } = await import("@/server/db/client");
  const { GET: list } = await import("@/app/api/sigint/captures/route");
  const { GET: detail } = await import("@/app/api/sigint/captures/[captureSessionId]/route");
  const { getAnalysisWorkerStatus } = await import("@/server/analysis-worker");
  delete process.env.HACKRF_WEBUI_SKIP_AI;
  delete process.env.SKIP_AI;
  const id = "linked-read";
  sqliteDb.prepare(`INSERT INTO capture_sessions
    (id, module, reason, status, started_at_ms, freq_hz, created_at_ms, updated_at_ms)
    VALUES (?, 'pmr', 'activity', 'saved', ?, 446006250, ?, ?)`).run(id, from, from, from);
  const jobs = () => sqliteDb.prepare("SELECT id FROM analysis_jobs WHERE capture_session_id = ?").all(id).length;
  const read = (suffix: string) => detail(request(`/api/sigint/captures/${id}${suffix}`, token), {
    params: Promise.resolve({ captureSessionId: id }),
  });
  const before = await getAnalysisWorkerStatus();
  assert.ok(before.enabled && !before.workerRunning);
  assert.equal(jobs(), 0);
  for (const scope of [`savedFrom=${from}&savedBefore=${now}`, `capture=${id}`]) {
    assert.equal((await list(request(`/api/sigint/captures?${scope}`, token))).status, 200);
  }
  const afterList = (await getAnalysisWorkerStatus()).workerRunning;
  assert.equal((await read("?analysis=existing")).status, 200);
  const linkedEffects = { afterList, afterDetail: (await getAnalysisWorkerStatus()).workerRunning, jobs: jobs() };
  // Positive control: normal SIGINT details still request the preferred analysis.
  assert.equal((await read("")).status, 200);
  assert.equal(jobs(), 1);
  assert.equal((await getAnalysisWorkerStatus()).workerRunning, true);
  assert.deepEqual(linkedEffects, { afterList: false, afterDetail: false, jobs: 0 });
});

const savedView = { id: "test", name: "Exact window", filters: {
  module: "all", reviewStatus: "pending", analysis: "all", hasAudio: false, hasRawIq: false, q: "", limit: 50,
  savedWindow: window,
} } as const;

test("saved views retain a valid time scope and reject a broken scope instead of broadening", () => {
  assert.deepEqual(deserializeSigintSavedViews(serializeSigintSavedViews([savedView])), [savedView]);
  const broken = { ...savedView, filters: { ...savedView.filters, savedWindow: { fromMs: from } } };
  assert.deepEqual(deserializeSigintSavedViews(JSON.stringify([broken])), []);
});
