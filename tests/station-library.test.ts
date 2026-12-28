import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import Module from "node:module";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

const folder = { id: "news", name: "News" };
const quartz = { module: "fm", freqHz: 101_900_000, sourceId: "quartz", label: "Quartz FM",
  bandId: null, channelNumber: null, folderId: folder.id, notes: "Morning", color: "cyan" };
const aviation = { module: "airband", freqHz: 121_500_000, sourceId: "guard", label: "Guard",
  bandId: "civil", channelNumber: 0, folderId: null, notes: "", color: "none" };
const bundle = { version: 1, folders: [folder], favorites: [quartz, aviation] };

test("0007 upgrades a pre-library SQLite database in place without touching captures, maps or metadata", async (t) => {
  const dir = mkdtempSync(path.resolve(".hermes/station-upgrade-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const dbPath = path.join(dir, "app.sqlite");
  const localArtifacts = ["maps-manifest.json", "presets.json", "recording.wav"];
  for (const name of localArtifacts) writeFileSync(path.join(dir, name), `fixture:${name}`);
  const db = new Database(dbPath);
  db.pragma("foreign_keys = ON");
  db.exec("CREATE TABLE __app_migrations (name TEXT PRIMARY KEY NOT NULL, applied_at_ms INTEGER NOT NULL)");
  for (const name of readdirSync("db/migrations").filter((name) => /^000[0-6]_.*\.sql$/.test(name)).sort()) {
    db.exec(readFileSync(path.join("db/migrations", name), "utf8"));
    db.prepare("INSERT INTO __app_migrations VALUES (?, 1)").run(name);
  }
  db.exec(`INSERT INTO app_settings VALUES ('legacy', '{"retained":true}', 1);
    INSERT INTO capture_sessions (id, module, reason, status, started_at_ms, created_at_ms, updated_at_ms, metadata_json)
      VALUES ('capture', 'fm', 'manual', 'completed', 1, 1, 1, '{"label":"Retained"}');
    INSERT INTO capture_files (id, capture_session_id, kind, format, relative_path, created_at_ms)
      VALUES ('file', 'capture', 'audio', 'wav', 'recording.wav', 1);`);
  db.close();
  const migrate = () => execFileSync(process.execPath, ["scripts/db/migrate.mjs"], {
    env: { ...process.env, HACKRF_WEBUI_DB_PATH: dbPath }, encoding: "utf8",
  });
  assert.match(migrate(), /applied 0007_station_library\.sql/);
  assert.match(migrate(), /no new migrations/);
  const upgraded = new Database(dbPath);
  t.after(() => upgraded.close());
  assert.deepEqual(upgraded.pragma("foreign_key_check"), []);
  assert.equal(upgraded.pragma("integrity_check", { simple: true }), "ok");
  assert.deepEqual(upgraded.prepare("SELECT id, metadata_json FROM capture_sessions").all(), [{ id: "capture", metadata_json: '{"label":"Retained"}' }]);
  assert.deepEqual(upgraded.prepare("SELECT relative_path FROM capture_files").all(), [{ relative_path: "recording.wav" }]);
  assert.deepEqual(upgraded.prepare("SELECT value_json FROM app_settings").all(), [{ value_json: '{"retained":true}' }]);
  for (const name of localArtifacts) assert.equal(readFileSync(path.join(dir, name), "utf8"), `fixture:${name}`);
  const foreignKeys = upgraded.pragma("foreign_key_list(station_favorites)") as { table: string }[];
  assert.deepEqual(foreignKeys.map(({ table }) => table), ["station_folders"]);
});

test("library route authenticates reads and writes, validates complete imports and merges duplicates without losing annotations", async (t) => {
  const dir = mkdtempSync(path.resolve(".hermes/station-api-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  process.env.HACKRF_WEBUI_DB_PATH = path.join(dir, "app.sqlite");
  delete process.env.NEXT_PUBLIC_HACKRF_WEBUI_TOKEN;
  process.env.HACKRF_WEBUI_TOKEN = "fixture-library-token";
  const loader = Module as typeof Module & { _load: (id: string, parent: unknown, main: boolean) => unknown };
  const load = loader._load;
  t.mock.method(loader, "_load", function (this: typeof Module, id: string, parent: unknown, main: boolean) {
    return id === "server-only" ? {} : load.call(this, id, parent, main);
  });
  const modulePath = "../src/app/api/library/route";
  assert.doesNotThrow(() => require.resolve(modulePath), "The authenticated library route is missing");
  const { GET, POST } = await import(modulePath);
  const { sqliteDb } = await import("../src/server/db/client");
  t.after(() => sqliteDb.close());
  const url = "http://localhost/api/library";
  const token = { Authorization: "Bearer fixture-library-token" };
  const send = (payload: unknown, headers = token) => POST(new Request(url, {
    method: "POST", headers, body: JSON.stringify(payload),
  }));
  const read = async () => (await GET(new Request(url, { headers: token }))).json();
  assert.equal((await GET(new Request(url))).status, 401);
  assert.equal((await send({ op: "import", data: bundle }, { Authorization: "Bearer wrong" })).status, 403);
  const foreign = { ...token, Origin: "http://outside.invalid" };
  assert.equal((await send({ op: "import", data: bundle }, foreign)).status, 403);
  assert.deepEqual(await read(), { folders: [], favorites: [], recents: [] });
  assert.equal((await send({ op: "import", data: bundle })).status, 200);
  const initial = await read();
  assert.deepEqual(initial.favorites.map(({ freqHz }: { freqHz: number }) => freqHz), [101_900_000, 121_500_000]);
  const malformed = [
    { ...quartz, module: "adsb" }, { ...quartz, freqHz: 200_000_000 }, { ...quartz, freqHz: 100_000_000.1 },
    { ...quartz, color: "url(unsafe)" }, { ...quartz, folderId: "missing" }, { ...quartz, label: " " },
    { ...aviation, bandId: null }, { ...quartz, notes: "x".repeat(513) },
  ];
  for (const bad of malformed) {
    const response = await send({ op: "import", data: { version: 1, folders: [{ id: "new", name: "New" }, folder],
      favorites: [{ ...quartz, freqHz: 100_000_000, folderId: "new" }, bad] } });
    assert.equal(response.status, 400);
    assert.deepEqual(await read(), initial);
  }
  const duplicate = await send({ op: "import", data: { ...bundle, favorites: [{ ...quartz, sourceId: "alias", notes: "Overwrite?" }, ...bundle.favorites] } });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await read(), initial);
  const rejected = await POST(new Request(url, { method: "POST", headers: token, body: " ".repeat(1024 * 1024 + 1) }));
  assert.equal(rejected.status, 413);
  const exported = await GET(new Request(`${url}?export=1`, { headers: token }));
  assert.equal(exported.headers.get("cache-control"), "no-store");
  assert.deepEqual(await exported.json(), bundle);
  assert.equal((await send({ op: "delete-folder", id: folder.id })).status, 200);
  assert.deepEqual((await read()).folders, []);
  assert.ok((await read()).favorites.every((row: { folderId: string | null }) => row.folderId === null));
});
