import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { constants } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { access, cp, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import Database from "better-sqlite3";
import { NextRequest } from "next/server";

import type { CaptureStorage, StoragePreview } from "@/lib/capture-storage";

const originalLoad = (Module as typeof Module & { _load: NodeJS.Require })._load;
(Module as typeof Module & { _load: unknown })._load = function (this: unknown, ...args: [string]) {
  return args[0] === "server-only" ? {} : Reflect.apply(originalLoad, this, args);
};

const project = process.cwd();
const time = Date.UTC(2026, 0, 2, 3, 4, 5);
const wav = Buffer.alloc(48);
wav.write("RIFF", 0); wav.writeUInt32LE(40, 4); wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(50_000, 24); wav.writeUInt32LE(100_000, 28); wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(4, 40); wav.writeUInt32LE(1234, 44);
const iq = Buffer.from([8, 7, 6, 5]);
const token = "fixture-only-token";
const base = "http://localhost/api/runtime/storage";
let workspace: string;
let root: string;
let db: Database.Database;
let routes: { GET(request: NextRequest): Promise<Response>; POST(request: NextRequest): Promise<Response> };
let clear: (request: NextRequest) => Promise<Response>;

before(async () => {
  workspace = await mkdtemp(path.join(os.tmpdir(), "capture-vault-test-"));
  root = path.join(workspace, "captures");
  process.env.HACKRF_WEBUI_DB_PATH = path.join(workspace, "fixture.sqlite");
  process.env.HACKRF_WEBUI_CAPTURE_ROOT = root;
  process.env.HACKRF_WEBUI_TOKEN = token;
  delete process.env.NEXT_PUBLIC_HACKRF_WEBUI_TOKEN;
  delete process.env.HACKRF_WEBUI_ALLOWED_ORIGINS;
  await cp(path.join(project, "db/migrations"), path.join(workspace, "db/migrations"), { recursive: true });
  process.chdir(workspace);
  routes = await import("@/app/api/runtime/storage/route");
  const client = await import("@/server/db/client");
  db = client.sqliteDb;
  clear = (await import("@/app/api/activity-events/route")).DELETE;
});

after(async () => {
  db?.close();
  process.chdir(project);
  if (workspace) await rm(workspace, { recursive: true, force: true });
});

function headers(overrides: HeadersInit = {}): Headers {
  const result = new Headers({ authorization: `Bearer ${token}` });
  new Headers(overrides).forEach((value, key) => result.set(key, value));
  return result;
}

function get(query = "", input = headers()): Promise<Response> {
  return routes.GET(new NextRequest(`${base}${query}`, { headers: input }));
}

function post(body: unknown, input = headers()): Promise<Response> {
  return routes.POST(new NextRequest(base, { method: "POST", headers: input, body: JSON.stringify(body) }));
}

function legacy(module = "pmr"): Promise<Response> {
  return clear(new NextRequest(`http://localhost/api/activity-events?module=${module}`, { method: "DELETE", headers: headers() }));
}

const relative = (id: string, extension = "wav", module = "pmr", stream = `stream-${id}`, stamp = "20260102_030405000") =>
  `2026/01/02/${module}/${stream}/${stamp}_activity.${extension}`;

async function store(relativePath: string, bytes: Uint8Array): Promise<string> {
  const name = path.join(root, relativePath);
  await mkdir(path.dirname(name), { recursive: true });
  await writeFile(name, bytes);
  return name;
}

function record(id: string, options: { offset?: number; module?: string; status?: string; event?: string; burst?: string } = {}) {
  const at = time + (options.offset ?? 0);
  db.prepare(`INSERT INTO capture_sessions
    (id,module,reason,status,started_at_ms,ended_at_ms,freq_hz,stream_id,location_json,metadata_json,
     created_at_ms,updated_at_ms,activity_event_id,burst_event_id)
    VALUES (?,?,'manual',?,?,?,?,?,'{"latitude":12.34}','{"label":"fixture-private-label"}',?,?,?,?)`)
    .run(id, options.module ?? "pmr", options.status ?? "saved", at, at + 1000, 446_000_000,
      `stream-${id}`, at, at, options.event ?? null, options.burst ?? null);
}

function fileRow(id: string, relativePath: string, size = wav.length, kind = "audio", format = "wav") {
  db.prepare(`INSERT INTO capture_files (id,capture_session_id,kind,format,relative_path,byte_size,created_at_ms)
    VALUES (lower(hex(randomblob(16))),?,?,?,?,?,?)`).run(id, kind, format, relativePath, size, time);
}

async function capture(id: string, options: Parameters<typeof record>[1] = {}) {
  record(id, options);
  const rel = relative(id, "wav", options.module);
  fileRow(id, rel);
  return store(rel, wav);
}

function review(id: string, status: string) {
  db.prepare(`INSERT INTO capture_reviews (capture_session_id,status,priority,notes,created_at_ms,updated_at_ms)
    VALUES (?,?,'normal','fixture-private-note',0,0) ON CONFLICT(capture_session_id) DO UPDATE SET status=excluded.status`).run(id, status);
}

async function preview(...ids: string[]): Promise<StoragePreview> {
  const response = await post({ action: "preview", ids });
  assert.equal(response.status, 200);
  return response.json();
}

function remove(ids: string[], ticket: string): Promise<Response> {
  return post({ action: "delete", ids, ticket });
}

function captureExists(id: string): boolean {
  return !!db.prepare("SELECT 1 FROM capture_sessions WHERE id=?").get(id);
}

async function temporaryMaps() {
  const maps = path.join(workspace, "public/tiles/osm");
  await mkdir(maps, { recursive: true });
  await writeFile(path.join(maps, "fixture.png"), Buffer.alloc(17));
  return maps;
}

function readTar(bytes: Buffer): Map<string, Buffer> {
  const result = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= bytes.length && bytes[offset] !== 0) {
    const header = bytes.subarray(offset, offset + 512);
    const name = header.subarray(0, 100).toString().split("\0")[0];
    const size = Number.parseInt(header.subarray(124, 136).toString(), 8);
    const checksum = Number.parseInt(header.subarray(148, 156).toString(), 8);
    assert.equal(checksum, header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0));
    assert.equal(header[156], 48);
    assert.match(name, /^(?:manifest\.json|[A-Za-z0-9_-]+\.(?:wav|cs8))$/);
    assert.equal(result.has(name), false);
    result.set(name, bytes.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  assert.equal(bytes.length - offset, 1024);
  assert.ok(bytes.subarray(offset).every((byte) => byte === 0));
  return result;
}

test("GET on a missing root is passive, and all public operations enforce token and Origin", async () => {
  assert.equal((await get("", new Headers())).status, 401);
  assert.equal((await get(`?apiToken=${token}`, new Headers())).status, 401);
  assert.equal((await post({ action: "preview", ids: ["none"] }, new Headers())).status, 401);
  assert.equal((await post({ action: "protect", ids: ["none"], protected: true }, headers({ origin: "https://unrelated.invalid" }))).status, 403);
  const response = await get();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const value: CaptureStorage = await response.json();
  assert.equal(value.partial, true);
  assert.equal(value.writable, false);
  assert.equal(value.totalCaptures, 0);
  await assert.rejects(access(root, constants.F_OK), { code: "ENOENT" });
});

for (const scenario of ["stale size", "stale second file", "oversized batch", "oversized file"] as const) {
  test(`IQ digest preflight rejects ${scenario} before reading payloads on every path`, async (t) => {
    const mib = 1024 ** 2;
    const stale = scenario.startsWith("stale");
    const sizes = scenario === "stale size" ? [4096 * mib] : scenario === "stale second file" ? [iq.length, 4096 * mib]
      : scenario === "oversized batch" ? [256 * mib, 256 * mib + 2] : [512 * mib + 2];
    const ids = sizes.map((_, i) => `check-budget-${i}`);
    const paths: string[] = [];
    const update = db.prepare("UPDATE capture_files SET byte_size=?, sha256=? WHERE capture_session_id=?");
    const digest = createHash("sha256").update(iq).digest("hex");
    for (const id of ids) {
      record(id, { module: "morse" });
      const rel = relative(id, "cs8", "morse");
      paths.push(await store(rel, iq));
      fileRow(id, rel, iq.length, "raw_iq", "cs8");
      update.run(iq.length, digest, id);
    }
    const { ticket } = await preview(...ids);
    for (const [i, file] of paths.entries()) {
      await truncate(file, sizes[i]); // Sparse: no multi-GiB writes or reads needed.
      update.run(stale && sizes[i] > 80 * mib ? 80 * mib : sizes[i], digest, ids[i]);
    }
    const sample = await fs.promises.open(paths[0], "r");
    const prototype = Object.getPrototypeOf(sample);
    await sample.close();
    // These are IQ-only sessions. Watch the real file read boundary rather than
    // mistaking a refusal *after* hashing a whole file for a bounded refusal.
    let reads = 0;
    const trap = t.mock.method(prototype, "read", () => { reads++; throw new Error("Unexpected payload read"); });
    try {
      const responses = [];
      for (const request of [() => post({ action: "export", ids }), () => post({ action: "preview", ids }),
        () => remove(ids, ticket), () => legacy("morse")]) {
        reads = 0;
        const response = await request();
        responses.push({ status: response.status, reads, message: (await response.json()).message });
      }
      assert.deepEqual(responses.map(r => r.reads), [0, 0, 0, 0], "export, preview, delete, Clear");
      assert.deepEqual(responses.map(r => r.status), [stale ? 409 : 413, 409, 409, 409]);
      if (!stale) {
        assert.match(responses[1].message, /512 MiB/);
        assert.match(responses[3].message, /512 MiB/);
      }
      if (scenario === "oversized file") {
        const page: CaptureStorage = await (await get("?module=morse")).json();
        assert.match(page.captures[0].blockedReason ?? "", /512 MiB/);
        assert.equal(page.captures[0].exportable, false);
      }
      assert.ok(ids.every(captureExists));
      for (const [i, file] of paths.entries()) assert.equal((await fs.promises.stat(file)).size, sizes[i]);
    } finally {
      trap.mock.restore();
      for (const [i, file] of paths.entries()) {
        await truncate(file, iq.length);
        update.run(iq.length, digest, ids[i]);
      }
      assert.equal((await remove(ids, ticket)).status, 409);
      const fresh = await preview(...ids);
      assert.equal((await remove(ids, fresh.ticket)).status, 200);
    }
  });
}

test("other users' recordings remain exportable but cannot be cleaned up", async (t) => {
  const id = "imported-owner";
  const file = await capture(id, { module: "maritime" });
  const { ticket } = await preview(id);
  // Model an effective account change without privileges or chown.
  const other = (await fs.promises.stat(file)).uid === 0 ? 1000 : 0;
  const account = t.mock.method(process as { geteuid(): number }, "geteuid", () => other);
  try {
    const page: CaptureStorage = await (await get("?module=maritime")).json();
    const archive = await post({ action: "export", ids: [id] });
    assert.equal(archive.status, 200);
    assert.deepEqual(readTar(Buffer.from(await archive.arrayBuffer())).get("capture-1.wav"), wav);
    assert.equal(page.captures[0].exportable, true);
    assert.match(page.captures[0].blockedReason ?? "", /owner|owned/i);
    assert.equal((await post({ action: "preview", ids: [id] })).status, 409);
    assert.equal((await remove([id], ticket)).status, 409);
    assert.equal((await legacy("maritime")).status, 409);
    assert.ok(captureExists(id));
    assert.deepEqual(await readFile(file), wav);
  } finally {
    account.mock.restore();
    db.prepare("DELETE FROM capture_sessions WHERE id=?").run(id);
    await rm(file, { force: true });
  }
});

for (const action of ["delete", "clear"] as const) {
  test(`${action} checks every original's owner under lock before moving the first file`, async (t) => {
    const ids = [`owner-${action}-a`, `owner-${action}-b`];
    const first = await capture(ids[0], { module: "maritime" });
    const second = await capture(ids[1], { module: "maritime" });
    const { ticket } = await preview(...ids);
    const stat = fs.lstatSync;
    const linkFile = fs.linkSync;
    const imported = stat(second, { bigint: true });
    const matches = (s: fs.BigIntStats) => s.dev === imported.dev && s.ino === imported.ino;
    db.exec(`CREATE TRIGGER reject_import BEFORE DELETE ON capture_sessions
      WHEN OLD.module = 'maritime' BEGIN SELECT RAISE(ABORT, 'fixture trigger'); END`);
    // Only the second inode appears foreign at the synchronous pre-move check.
    // Linux permits linking the service's probe but can refuse this original.
    let observed = 0;
    let denied = 0;
    const ownership = t.mock.method(fs, "lstatSync", ((name: fs.PathLike, options: fs.StatOptions) => {
      const s = stat(name, options);
      if (s && typeof s.ino === "bigint" && matches(s as fs.BigIntStats)) {
        observed++;
        s.uid = BigInt(imported.uid === BigInt(0) ? 1000 : 0);
      }
      return s;
    }) as typeof fs.lstatSync);
    const policy = t.mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (matches(stat(from, { bigint: true }))) {
        denied++;
        throw Object.assign(new Error("protected hardlinks"), { code: "EPERM" });
      }
      linkFile(from, to);
    });
    const moves = t.mock.method(fs, "renameSync");
    syncBuiltinESMExports();
    try {
      const refused = action === "delete" ? await remove(ids, ticket) : await legacy("maritime");
      assert.equal(refused.status, 409);
      assert.ok(observed > 0);
      assert.ok(ids.every(captureExists));
      assert.deepEqual({ moves: moves.mock.callCount(), denied, original: fs.existsSync(second) },
        { moves: 0, denied: 0, original: true });
      for (const file of [first, second]) {
        assert.deepEqual(await readFile(file), wav);
        assert.deepEqual(await readdir(path.dirname(file)), [path.basename(file)]);
      }
    } finally {
      moves.mock.restore();
      policy.mock.restore();
      ownership.mock.restore();
      syncBuiltinESMExports();
      db.exec("DROP TRIGGER reject_import");
      for (const id of ids) db.prepare("DELETE FROM capture_sessions WHERE id=?").run(id);
      for (const file of [first, second]) await rm(path.dirname(file), { recursive: true, force: true });
    }
  });
}

test("legacy Clear explains the batch limit instead of blaming locks on healthy recordings", async () => {
  const ids = Array.from({ length: 26 }, (_, n) => `limit-test-${n}`);
  const names = [];
  for (const id of ids) names.push(await capture(id, { module: "airband" }));
  const result = await legacy("airband");
  assert.equal(result.status, 409);
  assert.match((await result.json()).message, /25.*System Status/i);
  assert.ok(ids.every(captureExists));
  for (const name of names) assert.deepEqual(await readFile(name), wav);
  for (const id of ids) db.prepare("DELETE FROM capture_sessions WHERE id=?").run(id);
  for (const name of names) await rm(name);
});
test("inventory reports full totals, filters, date-ordered pages, and safe file issues", async () => {
  const maps = await temporaryMaps();
  await mkdir(root, { recursive: true });
  await symlink(maps, path.join(root, "outside-maps"));
  await symlink(path.join(maps, "fixture.png"), path.join(root, "unsafe.wav"));
  await store("extra/notes.txt", Buffer.alloc(23));
  await store("extra/untracked.cs8", iq);
  await capture("healthy");
  await store(relative("healthy", "cs8"), iq);
  fileRow("healthy", relative("healthy", "cs8"), iq.length, "raw_iq", "cs8");
  record("missing");
  fileRow("missing", relative("missing"));
  record("incomplete");
  await store(relative("incomplete"), wav.subarray(0, 44));
  fileRow("incomplete", relative("incomplete"));
  record("unsafe");
  fileRow("unsafe", "../private.wav");
  for (let i = 1; i <= 25; i++) record(`page-${i}`, { offset: i, module: "airband" });
  review("healthy", "discarded");

  const response = await get("?page=2&module=airband");
  assert.equal(response.status, 200);
  const value: CaptureStorage = await response.json();
  assert.equal(value.page, 2);
  assert.equal(value.captures.length, 0);
  assert.equal(value.totalCaptures, 25);
  assert.deepEqual(value.usage, { wav: 92, iq: 8, other: 23, maps: 17, database: value.usage.database });
  assert.ok((value.usage.database ?? 0) > 0);
  assert.ok((value.totalBytes ?? 0) >= (value.freeBytes ?? 0) && (value.freeBytes ?? 0) > 0);
  assert.equal(value.writable, true);
  assert.equal(value.partial, true);
  assert.deepEqual(value.issues, { orphanFiles: 1, orphanBytes: 4, missing: 1, incomplete: 26, unsafe: 1 });
  assert.ok(value.modules.some((entry) => entry.module === "pmr" && entry.bytes === 96 && entry.captures === 4));

  const page2 = await (await get("?page=2")).json() as CaptureStorage;
  assert.equal(page2.totalCaptures, 29);
  assert.deepEqual(page2.captures.map(({ id }) => id), ["healthy", "incomplete", "missing", "unsafe"]);
  const discarded = await (await get("?filter=discarded")).json() as CaptureStorage;
  assert.deepEqual(discarded.captures.map(({ id, review, protected: locked, exportable, blockedReason }) =>
    [id, review, locked, exportable, blockedReason]), [["healthy", "discarded", false, true, null]]);
  const issues = await (await get("?module=pmr&filter=issues")).json() as CaptureStorage;
  assert.equal(issues.totalCaptures, 3);
  assert.equal((await get("?page=0")).status, 400);
  assert.equal((await get("?page=1.5")).status, 400);
  assert.equal((await get("?filter=unknown")).status, 400);
  assert.equal((await get("?module=fm")).status, 400);
  assert.equal((await get("?module=pmr&module=airband")).status, 400);
  assert.equal(JSON.stringify(value).includes(workspace), false);
  assert.equal(JSON.stringify(value).includes("fixture-private"), false);
});

test("locks are whole-batch and independent of review; legacy clear refuses the whole module", async () => {
  const healthy = path.join(root, relative("healthy"));
  const unlocked = await capture("same-module");
  for (const ids of [[], ["healthy", "healthy"], Array.from({ length: 26 }, (_, i) => `d-${i}`)]) {
    assert.equal((await post({ action: "protect", ids, protected: true })).status, 400);
  }
  assert.equal((await post({ action: "protect", ids: ["healthy", "unknown"], protected: true })).status, 409);
  assert.equal((await (await get("?filter=protected")).json()).totalCaptures, 0);
  const protectedResponse = await post({ action: "protect", ids: ["healthy"], protected: true });
  assert.equal(protectedResponse.status, 200);
  assert.deepEqual(await protectedResponse.json(), { count: 1 });
  review("healthy", "kept");
  const filtered = await (await get("?filter=protected")).json() as CaptureStorage;
  assert.deepEqual(filtered.captures.map(({ id, review }) => [id, review]), [["healthy", "kept"]]);
  assert.equal((await post({ action: "preview", ids: ["healthy"] })).status, 409);
  const refused = await legacy();
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).message, /protected/i);
  assert.ok(captureExists("same-module"));
  assert.deepEqual(await readFile(healthy), wav);
  assert.deepEqual(await readFile(unlocked), wav);
  assert.equal((await post({ action: "protect", ids: ["healthy"], protected: false })).status, 200);
  assert.equal((await post({ action: "preview", ids: ["healthy"] })).status, 409);
  review("healthy", "flagged");
  assert.equal((await post({ action: "preview", ids: ["healthy"] })).status, 409);
  const kept = await capture("legacy-kept", { module: "maritime" });
  review("legacy-kept", "kept");
  assert.equal((await legacy("maritime")).status, 409);
  assert.equal(captureExists("legacy-kept"), true);
  assert.deepEqual(await readFile(kept), wav);
  review("legacy-kept", "flagged");
  assert.equal((await legacy("maritime")).status, 409);
  review("legacy-kept", "discarded");
  assert.equal((await legacy("maritime")).status, 204);
  await assert.rejects(access(kept), { code: "ENOENT" });
  review("healthy", "discarded");
});

test("legacy clear does not remove other modules' locked bytes through a stale file alias", async () => {
  const kept = await capture("cross-module-lock", { module: "morse" });
  assert.equal((await post({ action: "protect", ids: ["cross-module-lock"], protected: true })).status, 200);
  record("cross-module-alias", { module: "maritime" });
  fileRow("cross-module-alias", `/${relative("cross-module-lock", "wav", "morse")}`);
  const response = await legacy("maritime");
  assert.equal(response.status, 409);
  assert.match((await response.json()).message, /protected|shared/i);
  assert.ok(captureExists("cross-module-alias"));
  assert.ok(captureExists("cross-module-lock"));
  assert.deepEqual(await readFile(kept), wav);
});

test("exports an exact bounded regular-file TAR with allowlisted metadata", async () => {
  const response = await post({ action: "export", ids: ["healthy"] });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("content-type"), "application/x-tar");
  assert.match(response.headers.get("content-disposition") ?? "", /^attachment;.*\.tar/);
  const tar = readTar(Buffer.from(await response.arrayBuffer()));
  assert.equal(tar.size, 3);
  assert.deepEqual([...tar].find(([name]) => name.endsWith(".wav"))?.[1], wav);
  assert.deepEqual([...tar].find(([name]) => name.endsWith(".cs8"))?.[1], iq);
  const manifest = tar.get("manifest.json")!.toString();
  const parsed = JSON.parse(manifest);
  assert.equal(parsed.captures[0].module, "pmr");
  assert.equal(parsed.captures[0].freqHz, 446_000_000);
  assert.equal(parsed.captures[0].files.length, 2);
  assert.equal(/fixture-private|latitude|stream-healthy|2026\/01\/02/.test(manifest), false);
  record("large");
  const large = relative("large", "cs8");
  const largePath = await store(large, iq);
  const size = 1024 * 1024 * 1024;
  await truncate(largePath, size);
  fileRow("large", large, size, "raw_iq", "cs8");
  assert.equal((await post({ action: "export", ids: ["large"] })).status, 413);
});

test("stale tickets, changed batch membership, and changed linked metadata never delete any member", async () => {
  const one = await capture("stale-one");
  const two = await capture("stale-two");
  const ids = ["stale-one", "stale-two"];
  let saved = await preview(...ids);
  assert.equal(saved.count, 2);
  assert.equal(saved.bytes, wav.length * 2);
  assert.equal(saved.files, 2);
  assert.ok(saved.expiresAt > Date.now() && saved.expiresAt <= Date.now() + 120_000);
  assert.equal(saved.validForMs, 60_000);
  assert.equal((await remove([ids[0]], saved.ticket)).status, 409);
  assert.equal((await remove(ids, saved.ticket)).status, 409);
  saved = await preview(...ids);
  const replacement = `${two}.new`;
  await writeFile(replacement, wav);
  await rm(two);
  await link(replacement, two);
  await rm(replacement);
  assert.equal((await remove(ids, saved.ticket)).status, 409);
  saved = await preview(...ids);
  db.prepare("UPDATE capture_files SET metadata_json=? WHERE capture_session_id=?").run('{"fixture":true}', ids[0]);
  assert.equal((await remove(ids, saved.ticket)).status, 409);
  saved = await preview(...ids);
  await post({ action: "protect", ids: [ids[1]], protected: true });
  assert.equal((await remove(ids, saved.ticket)).status, 409);
  assert.ok(ids.every(captureExists));
  assert.deepEqual(await readFile(one), wav);
  assert.deepEqual(await readFile(two), wav);
});

test("delete refuses unsafe, untracked, shared, incomplete, active and evidence-linked selections", async () => {
  const good = await capture("good-control");
  const dangerous: string[] = [];
  for (const id of ["active", "queued", "symlink", "hardlink", "alias", "untracked-pair", "unsupported", "outside-metadata"]) {
    dangerous.push(id);
    record(id, { status: id === "active" ? "writing" : "saved" });
    const rel = relative(id);
    const absolute = path.join(root, rel);
    await mkdir(path.dirname(absolute), { recursive: true });
    if (id === "symlink") await symlink(good, absolute);
    else if (id === "hardlink") await link(path.join(root, relative("same-module")), absolute);
    else if (id === "alias") {
      fileRow(id, relative("good-control", "cs8"), iq.length, "raw_iq", "cs8");
      await store(relative("good-control", "cs8"), iq);
      continue;
    } else await store(rel, wav);
    fileRow(id, rel, wav.length, "audio", id === "unsupported" ? "mp3" : "wav");
    if (id === "queued") db.prepare(`INSERT INTO analysis_jobs
      (id,capture_session_id,engine,status,created_at_ms) VALUES ('queued-job',?,'fixture','queued',0)`).run(id);
    if (id === "untracked-pair") await store(relative(id, "cs8"), iq);
  }
  db.prepare(`INSERT INTO analysis_jobs (id,capture_session_id,engine,status,created_at_ms)
    VALUES ('linked-job','same-module','fixture','completed',0)`).run();
  db.prepare(`INSERT INTO analysis_findings (id,analysis_job_id,kind,data_json,created_at_ms)
    VALUES ('linked-finding','linked-job','morse_decode',?,0)`).run(JSON.stringify({ evidence: { wav: { path: relative("outside-metadata") } } }));
  for (const id of dangerous) {
    assert.equal((await post({ action: "preview", ids: [id] })).status, 409, id);
  }
  assert.equal((await post({ action: "preview", ids: ["healthy", "queued"] })).status, 409);
  assert.deepEqual(await readFile(good), wav);
  assert.equal((await post({ action: "export", ids: ["symlink"] })).status, 409);
  assert.equal((await post({ action: "export", ids: ["alias"] })).status, 409);
});

test("preview detects persisted digest mismatch even with the original size", async () => {
  const saved = await capture("digest-mismatch");
  db.prepare("UPDATE capture_files SET sha256=? WHERE capture_session_id=?").run("0".repeat(64), "digest-mismatch");
  assert.equal((await post({ action: "preview", ids: ["digest-mismatch"] })).status, 409);
  assert.equal((await post({ action: "export", ids: ["digest-mismatch"] })).status, 409);
  assert.deepEqual(await readFile(saved), wav);
  db.prepare("UPDATE capture_files SET sha256=? WHERE capture_session_id=?")
    .run(createHash("sha256").update(wav).digest("hex"), "digest-mismatch");
  assert.equal((await preview("digest-mismatch")).files, 1);
});

test("preview can distinguish in-capture evidence from a link to another capture", async () => {
  await capture("local-evidence");
  db.prepare(`INSERT INTO analysis_jobs (id,capture_session_id,engine,status,created_at_ms)
    VALUES ('local-evidence-job','local-evidence','fixture','completed',0)`).run();
  db.prepare(`INSERT INTO analysis_findings (id,analysis_job_id,kind,data_json,created_at_ms)
    VALUES ('local-evidence-finding','local-evidence-job','morse_decode',?,0)`).run(JSON.stringify({ evidence: { wav: { path: relative("local-evidence") } } }));
  assert.equal((await preview("local-evidence")).files, 1);
});

test("changing a lock invalidates outstanding previews even if the change is reversed", async () => {
  const saved = await capture("lock-roundtrip");
  const { ticket } = await preview("lock-roundtrip");
  for (const protectedValue of [true, false]) {
    assert.equal((await post({ action: "protect", ids: ["lock-roundtrip"], protected: protectedValue })).status, 200);
  }
  assert.equal((await remove(["lock-roundtrip"], ticket)).status, 409);
  assert.deepEqual(await readFile(saved), wav);
});

test("batch deletion rolls staged files back when the real SQLite commit path rejects", async () => {
  const a = await capture("rollback-a");
  const b = await capture("rollback-b");
  const ids = ["rollback-a", "rollback-b"];
  const ticket = await preview(...ids);
  db.exec(`CREATE TRIGGER reject_fixture_delete BEFORE DELETE ON capture_sessions
    WHEN OLD.id = 'rollback-b' BEGIN SELECT RAISE(ABORT, 'fixture trigger'); END`);
  try {
    const response = await remove(ids, ticket.ticket);
    assert.equal(response.status, 409);
    assert.equal((await response.text()).includes("fixture trigger"), false);
    assert.ok(ids.every(captureExists));
    assert.deepEqual(await readFile(a), wav);
    assert.deepEqual(await readFile(b), wav);
    assert.deepEqual(await readdir(path.dirname(a)), [path.basename(a)]);
    assert.deepEqual(await readdir(path.dirname(b)), [path.basename(b)]);
  } finally {
    db.exec("DROP TRIGGER reject_fixture_delete");
  }
});

test("ticket is single use across concurrent consumers; delete preserves activity, burst and unrelated tracks", async () => {
  db.prepare(`INSERT INTO activity_events (id,module,mode,label,freq_hz,started_at_ms,ended_at_ms,created_at_ms)
    VALUES ('retain-event','pmr','manual','fixture',446000000,0,1,0)`).run();
  db.prepare(`INSERT INTO burst_events (id,activity_event_id,module,mode,label,freq_hz,started_at_ms,ended_at_ms,created_at_ms,updated_at_ms)
    VALUES ('retain-burst','retain-event','pmr','manual','fixture',446000000,0,1,0,0)`).run();
  const a = await capture("delete-a", { event: "retain-event", burst: "retain-burst" });
  const b = await capture("delete-b", { event: "retain-event", burst: "retain-burst" });
  const unrelated = await store("extra/keep.wav", wav);
  const ids = ["delete-a", "delete-b"];
  const ticket = await preview(...ids);
  const results = await Promise.all([remove([...ids].reverse(), ticket.ticket), remove(ids, ticket.ticket)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  assert.deepEqual(await results.find(({ status }) => status === 200)!.json(), { count: 2 });
  assert.equal(ids.some(captureExists), false);
  await assert.rejects(access(a), { code: "ENOENT" });
  await assert.rejects(access(b), { code: "ENOENT" });
  assert.deepEqual(await readFile(unrelated), wav);
  assert.ok(db.prepare("SELECT 1 FROM activity_events WHERE id='retain-event'").get());
  assert.ok(db.prepare("SELECT 1 FROM burst_events WHERE id='retain-burst'").get());
  assert.deepEqual(db.pragma("foreign_key_check"), []);
});

test("pre-linkage streams require matching capture and burst metadata, not just a plausible folder", async () => {
  const owner = "stream-1735815845000";
  const metadata = JSON.stringify({ sessionId: owner });
  db.prepare(`INSERT INTO activity_events (id,module,mode,label,freq_hz,started_at_ms,ended_at_ms,created_at_ms)
    VALUES ('old-event','pmr','manual','fixture',446000000,0,1,0)`).run();
  db.prepare(`INSERT INTO burst_events (id,activity_event_id,module,mode,label,freq_hz,started_at_ms,ended_at_ms,created_at_ms,updated_at_ms,metadata_json)
    VALUES ('old-burst','old-event','pmr','manual','fixture',446000000,0,1,0,0,?)`).run(metadata);
  const ids = ["old-session"];
  record(ids[0], { event: "old-event", burst: "old-burst", offset: 1_000_000 });
  db.prepare("UPDATE capture_sessions SET stream_id=NULL,metadata_json=? WHERE id=?").run(metadata, ids[0]);
  const w = relative(ids[0], "wav", "pmr", owner);
  const i = relative(ids[0], "cs8", "pmr", owner);
  fileRow(ids[0], w); fileRow(ids[0], i, iq.length, "raw_iq", "cs8");
  const a = await store(w, wav); const b = await store(i, iq);
  const sibling = await store(relative(ids[0], "wav", "pmr", owner, "20260102_030406000"), wav);
  const entry = async () => ((await (await get()).json()) as CaptureStorage).captures.find(row => row.id === ids[0]);
  assert.equal((await entry())?.issue, null);
  assert.equal((await entry())?.files, 2);
  assert.equal((await post({ action: "export", ids })).status, 200);
  const ticket = await preview(...ids);
  const edit = db.prepare("UPDATE burst_events SET metadata_json=? WHERE id='old-burst'");
  edit.run('{"sessionId":"stream-1735815845001"}');
  assert.equal((await entry())?.issue, "unsafe");
  assert.equal((await remove(ids, ticket.ticket)).status, 409);
  assert.equal((await post({ action: "preview", ids })).status, 409);
  assert.deepEqual(await readFile(a), wav);
  edit.run(metadata);
  assert.equal((await remove(ids, (await preview(...ids)).ticket)).status, 200);
  await assert.rejects(access(b), { code: "ENOENT" });
  assert.deepEqual(await readFile(sibling), wav);
});

test("large IQ recordings export as bounded chunks without buffering the archive in RAM", async () => {
  const id = "long-recording";
  record(id);
  const large = relative(id, "cs8");
  const file = await store(large, iq);
  const size = 34 * 1024 ** 2;
  await truncate(file, size);
  fileRow(id, large, size, "raw_iq", "cs8");
  const res = await post({ action: "export", ids: [id] });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    assert.ok(value.length <= 256 * 1024);
  }
  assert.equal(length, Number(res.headers.get("content-length")));
  assert.ok(length > size);
  const cancelled = await post({ action: "export", ids: [id] });
  const consumer = cancelled.body!.getReader();
  await consumer.read();
  await consumer.cancel();
  assert.equal((await post({ action: "protect", ids: [id], protected: true })).status, 200);
});

test("export aborts before the TAR trailer if recording bytes change while the consumer is reading", async () => {
  const id = "change-mid-export";
  const file = await capture(id);
  const res = await post({ action: "export", ids: [id] });
  const reader = res.body!.getReader();
  assert.ok((await reader.read()).value?.length);
  const changed = Buffer.from(wav);
  changed[44] ^= 0x7f;
  await writeFile(file, changed);
  await assert.rejects(async () => { while (!(await reader.read()).done) { /* drain */ } }, /could not be exported/);
  assert.ok(captureExists(id));
});

test("protected legacy directory aliases prevent staged cleanup and module Clear from deleting the target", async () => {
  const id = "target-original";
  const file = await capture(id, { module: "maritime" });
  const ticket = await preview(id);
  const owner = "alias-owner";
  record(owner);
  const alias = relative(owner);
  fileRow(owner, alias);
  const reference = path.join(root, alias);
  await symlink(path.relative(path.dirname(path.dirname(reference)), path.dirname(file)), path.dirname(reference), "dir");
  assert.equal((await post({ action: "protect", ids: [owner], protected: true })).status, 200);
  assert.deepEqual(await readFile(reference), wav);
  assert.equal((await remove([id], ticket.ticket)).status, 409);
  assert.equal((await post({ action: "preview", ids: [id] })).status, 409);
  assert.equal((await legacy("maritime")).status, 409);
  assert.equal(captureExists(id), true);
  assert.deepEqual(await readFile(reference), wav);
});

test("a volume with no hard links cannot strand originals on SQLite refusal", async (t) => {
  const id = "no-hardlinks";
  const file = await capture(id);
  const saved = await preview(id);
  db.exec(`CREATE TRIGGER reject_nolink BEFORE DELETE ON capture_sessions
    WHEN OLD.id = 'no-hardlinks' BEGIN SELECT RAISE(ABORT, 'fixture trigger'); END`);
  const noLinks = t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error("No hard links"), { code: "EOPNOTSUPP" }); });
  syncBuiltinESMExports();
  try {
    assert.equal((await remove([id], saved.ticket)).status, 409);
    assert.ok(noLinks.mock.callCount() > 0);
    assert.ok(captureExists(id));
    assert.deepEqual(await readFile(file), wav);
    assert.deepEqual(await readdir(path.dirname(file)), [path.basename(file)]);
  } finally {
    noLinks.mock.restore();
    syncBuiltinESMExports();
    db.exec("DROP TRIGGER reject_nolink");
  }
});

test("a complete IQ recording above 64 MiB with a valid digest is exportable; mismatch still blocks", async () => {
  const id = "morse-digest";
  const rel = relative(id, "cs8", "morse");
  const name = await store(rel, iq);
  const size = 80 * 1024 ** 2;
  await truncate(name, size);
  record(id, { module: "morse" });
  fileRow(id, rel, size, "raw_iq", "cs8");
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(name)) hash.update(chunk);
  const setHash = db.prepare("UPDATE capture_files SET sha256=? WHERE capture_session_id=?");
  setHash.run(hash.digest("hex"), id);
  const response = await post({ action: "export", ids: [id] });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  let received = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    received += part.value.length;
  }
  assert.ok(received > size);
  setHash.run("0".repeat(64), id);
  assert.equal((await post({ action: "export", ids: [id] })).status, 409);
});

test("whole-volume usage excludes reserved free blocks without counting them as recordable", async () => {
  const { capacity } = await import("@/server/capture-storage-fs");
  const { statfs } = await import("node:fs/promises");
  await mkdir(root, { recursive: true });
  const stats = await statfs(root, { bigint: true });
  const usage = await capacity(root);
  assert.ok(usage.usedBytes != null);
  assert.ok(Math.abs(usage.usedBytes - Number((stats.blocks - stats.bfree) * stats.bsize)) < 128 * 1024 ** 2);
  assert.ok(Math.abs(usage.freeBytes! - Number(stats.bavail * stats.bsize)) < 128 * 1024 ** 2);
});
