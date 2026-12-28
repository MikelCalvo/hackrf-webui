import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Module from "node:module";
import test from "node:test";

import Database from "better-sqlite3";

const execFileAsync = promisify(execFile);
type ModuleLoader = (request: string, parent: unknown, isMain: boolean) => unknown;
const moduleWithLoad = Module as typeof Module & { _load: ModuleLoader };
const originalLoad = moduleWithLoad._load;

moduleWithLoad._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
  if (request === "server-only") {
    return {};
  }
  return originalLoad.call(this, request, parent, isMain);
};

async function prepareDb(dbPath: string): Promise<void> {
  await execFileAsync(process.execPath, ["./scripts/db/migrate.mjs"], {
    cwd: process.cwd(),
    env: { ...process.env, HACKRF_WEBUI_DB_PATH: dbPath },
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
}

function seedCapture(dbPath: string, relativePath: string): void {
  const sqlite = new Database(dbPath);
  try {
    const nowMs = Date.UTC(2026, 0, 2, 3, 4, 5);
    sqlite.prepare(`
      INSERT INTO capture_sessions (
        id,
        module,
        reason,
        status,
        started_at_ms,
        freq_hz,
        demod_mode,
        created_at_ms,
        updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("session-1", "sigint", "activity", "completed", nowMs, 145_500_000, "fm", nowMs, nowMs);

    sqlite.prepare(`
      INSERT INTO capture_files (
        id,
        capture_session_id,
        kind,
        format,
        relative_path,
        byte_size,
        created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run("file-1", "session-1", "audio", "wav", relativePath, 128, nowMs);
  } finally {
    sqlite.close();
  }
}

test("capture storage rejects path traversal before exposing files", async () => {
  const { captureAbsolutePath } = await import("@/server/storage");

  assert.equal(captureAbsolutePath("../outside.wav"), null);
  assert.equal(captureAbsolutePath("safe/../../outside.wav"), null);
  assert.equal(captureAbsolutePath("safe\\..\\..\\outside.wav"), null);
  assert.match(captureAbsolutePath("2026/01/02/sigint/session-1/audio.wav") ?? "", /data\/captures\/2026\/01\/02\/sigint\/session-1\/audio\.wav$/);
});

const archiveFilters = {
  module: "all",
  reviewStatus: "all",
  analysis: "all",
  hasAudio: false,
  hasRawIq: false,
  q: "",
} as const;

test("SIGINT capture summaries from a disposable archive", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hackrf-webui-sigint-test-"));
  const dbPath = path.join(workspace, "app.sqlite");
  const previousDbPath = process.env.HACKRF_WEBUI_DB_PATH;
  process.env.HACKRF_WEBUI_DB_PATH = dbPath;

  try {
    await prepareDb(dbPath);
    seedCapture(dbPath, "../../outside.wav");

    const { getSigintCaptureDetail, listSigintCaptureSummaries } = await import("@/server/sigint-store");
    const list = listSigintCaptureSummaries({
      module: "all",
      reviewStatus: "all",
      analysis: "all",
      hasAudio: false,
      hasRawIq: false,
      q: "",
      limit: 10,
    });
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0].audioCapture, null);

    const detail = getSigintCaptureDetail("session-1");
    assert.ok(detail);
    assert.equal(detail.audioCapture, null);

    const sqlite = new Database(dbPath);
    try {
      const add = sqlite.prepare(`INSERT INTO capture_sessions
        (id, module, reason, status, started_at_ms, created_at_ms, updated_at_ms, metadata_json)
        VALUES (?, 'pmr', 'activity', 'completed', ?, 0, 0, ?)`);
      sqlite.transaction(() => {
        add.run("old-a", 1, JSON.stringify({ label: "Árchive beacon" }));
        add.run("old-b", 1, JSON.stringify({ label: "Árchive beacon" }));
        add.run("old-c", 2, JSON.stringify({ label: "Árchive beacon" }));
        for (let i = 0; i < 810; i += 1) add.run(`new-${i}`, 1000 + i, null);
      })();
      sqlite.prepare(`INSERT INTO capture_reviews
        (capture_session_id, status, priority, created_at_ms, updated_at_ms)
        VALUES ('old-b', 'flagged', 'high', 0, 0)`).run();
      const addTranscript = sqlite.prepare(`INSERT INTO capture_transcripts
        (id, capture_session_id, engine, text, created_at_ms) VALUES (?, 'old-b', ?, ?, 0)`);
      addTranscript.run("preview", "a-preview", "Routine text");
      addTranscript.run("alternate", "z-alternate", "Rare phrase %_");
    } finally {
      sqlite.close();
    }

    await t.test("full archive totals are independent of page size", () => {
      const result = listSigintCaptureSummaries({ ...archiveFilters, limit: 200 });
      assert.equal(result.items.length, 200);
      assert.equal(result.counts.total, 814);
      assert.equal(result.counts.flagged, 1);
      assert.equal(result.counts.withAudio, 0);
    });

    await t.test("search and pagination include old matches in deterministic order", () => {
      const filters = { ...archiveFilters, q: " áRCHIVE BEACON ", limit: 2 };
      const first = listSigintCaptureSummaries(filters);
      const secondPage = { ...filters, offset: 2 };
      const second = listSigintCaptureSummaries(secondPage);
      assert.equal(first.counts.total, 3);
      assert.equal(second.counts.total, 3);
      assert.deepEqual(first.items.map((item) => item.id), ["old-c", "old-b"]);
      assert.deepEqual(second.items.map((item) => item.id), ["old-a"]);
    });

    await t.test("historical review filters and non-preview transcripts work together", () => {
      const flagged = listSigintCaptureSummaries({ ...archiveFilters, reviewStatus: "flagged", limit: 20 });
      assert.deepEqual(flagged.items.map((item) => item.id), ["old-b"]);
      const result = listSigintCaptureSummaries({ ...archiveFilters, reviewStatus: "flagged", q: "RARE PHRASE %_", limit: 20 });
      assert.deepEqual(result.items.map((item) => item.id), ["old-b"]);
      assert.equal(result.counts.total, 1);
    });
  } finally {
    if (previousDbPath === undefined) {
      delete process.env.HACKRF_WEBUI_DB_PATH;
    } else {
      process.env.HACKRF_WEBUI_DB_PATH = previousDbPath;
    }
    await rm(workspace, { recursive: true, force: true });
  }
});
