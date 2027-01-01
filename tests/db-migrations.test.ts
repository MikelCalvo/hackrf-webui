import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import Database from "better-sqlite3";

const execFileAsync = promisify(execFile);

async function migrate(dbPath: string) {
  return execFileAsync(process.execPath, ["./scripts/db/migrate.mjs"], {
    cwd: process.cwd(),
    env: { ...process.env, HACKRF_WEBUI_DB_PATH: dbPath },
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
}

test("db:migrate initializes the schema and is idempotent on a fresh database", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hackrf-webui-db-test-"));
  const dbPath = path.join(workspace, "app.sqlite");

  try {
    const first = await migrate(dbPath);
    assert.match(first.stdout, /applied 0000_initial\.sql/);
    assert.match(first.stdout, /ready at /);

    const sqlite = new Database(dbPath, { readonly: true });
    try {
      const tableNames = sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
        .all()
        .map((row) => (row as { name: string }).name);
      assert.deepEqual(
        [
          "__app_migrations",
          "activity_events",
          "adsb_track_points",
          "ais_track_points",
          "analysis_findings",
          "analysis_jobs",
          "app_settings",
          "burst_events",
          "capture_files",
          "capture_protection",
          "capture_reviews",
          "capture_sessions",
          "capture_tags",
          "capture_transcripts",
          "fm_receptions",
          "fm_scans",
          "scan_runs",
          "station_folders",
          "station_favorites",
          "station_recents",
        ].every((name) => tableNames.includes(name)),
        true,
      );

      const migrationCount = sqlite
        .prepare("SELECT COUNT(*) AS count FROM __app_migrations")
        .get() as { count: number };
      assert.equal(migrationCount.count, 10);
    } finally {
      sqlite.close();
    }

    const second = await migrate(dbPath);
    assert.doesNotMatch(second.stdout, /applied \d{4}_/);
    assert.match(second.stdout, /no new migrations/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("db:migrate upgrades an occupied eight-migration database without changing previous data", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hackrf-webui-db-upgrade-"));
  const dbPath = path.join(workspace, "app.sqlite");
  try {
    const before = new Database(dbPath);
    try {
      before.exec("CREATE TABLE __app_migrations (name TEXT PRIMARY KEY NOT NULL, applied_at_ms INTEGER NOT NULL)");
      const predecessorFiles = [
        "0000_initial.sql", "0001_track_metadata.sql", "0002_track_query_indexes.sql",
        "0003_sigint_capture_reviews.sql", "0004_analysis_queue_unique.sql",
        "0005_radio_session_linkage.sql", "0006_burst_events.sql", "0007_station_library.sql",
      ];
      for (const file of predecessorFiles) {
        const sql = await readFile(path.join("db/migrations", file), "utf8");
        before.transaction(() => {
          before.exec(sql);
          before.prepare("INSERT INTO __app_migrations VALUES (?, 1)").run(file);
        })();
      }
      before.prepare("INSERT INTO station_folders VALUES (?, ?, ?)").run("favorites", "My stations", "my stations");
      before.prepare(`
        INSERT INTO station_favorites (module, freq_hz, source_id, label, folder_id, notes, color, position)
        VALUES ('fm', 99300000, 'manual:993', 'Manual name', 'favorites', 'Keep me', 'cyan', 0)
      `).run();
      before.exec(`INSERT INTO capture_sessions (id,module,reason,status,started_at_ms,created_at_ms,updated_at_ms)
        VALUES ('old','pmr','manual','saved',1,1,1);
        INSERT INTO capture_reviews (capture_session_id,status,priority,notes,created_at_ms,updated_at_ms)
        VALUES ('old','kept','normal','preserved',1,1)`);
      assert.equal(before.prepare("SELECT count(*) AS count FROM __app_migrations").pluck().get(), 8);
    } finally {
      before.close();
    }

    const first = await migrate(dbPath);
    assert.match(first.stdout, /applied 0008_fm_history\.sql/);
    assert.match(first.stdout, /applied 0009_capture_protection\.sql/);
    const second = await migrate(dbPath);
    assert.match(second.stdout, /no new migrations/);

    const after = new Database(dbPath);
    try {
      after.pragma("foreign_keys = ON");
      assert.equal(after.prepare("SELECT count(*) AS count FROM __app_migrations").pluck().get(), 10);
      assert.equal(after.prepare("SELECT count(*) AS count FROM __app_migrations WHERE applied_at_ms = 1").pluck().get(), 8);
      assert.deepEqual(after.prepare("SELECT * FROM station_folders").get(), {
        id: "favorites", name: "My stations", name_key: "my stations",
      });
      assert.deepEqual(after.prepare("SELECT label, notes, folder_id FROM station_favorites").get(), {
        label: "Manual name", notes: "Keep me", folder_id: "favorites",
      });
      assert.equal(after.prepare("SELECT count(*) AS count FROM fm_receptions").pluck().get(), 0);
      assert.equal(after.prepare("SELECT count(*) AS count FROM fm_scans").pluck().get(), 0);
      assert.equal(after.prepare("SELECT count(*) FROM capture_protection").pluck().get(), 0);
      const lock = after.prepare("INSERT INTO capture_protection (capture_session_id) VALUES (?)");
      lock.run("old");
      assert.throws(() => lock.run("absent"), { code: "SQLITE_CONSTRAINT_FOREIGNKEY" });
      assert.deepEqual(after.prepare("SELECT status, notes FROM capture_reviews").get(), { status: "kept", notes: "preserved" });
      after.prepare("DELETE FROM capture_protection WHERE capture_session_id = ?").run("old");
      assert.equal(after.prepare("SELECT count(*) FROM capture_reviews").pluck().get(), 1);
      assert.deepEqual(after.pragma("foreign_key_check"), []);
    } finally {
      after.close();
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
