import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";

import Database from "better-sqlite3";
import type { FmHistory, FmObservation, FmScan, FmSite } from "../src/lib/fm-survey";

// Next resolves this marker to an empty module on the server. Keep real storage and auth.
type Loader = (request: string, ...args: unknown[]) => unknown;
const loader = Module as unknown as { _load: Loader };
const originalLoad = loader._load;
const workspace = mkdtempSync(path.join(os.tmpdir(), "hackrf-fm-history-"));
const dbPath = path.join(workspace, "app.sqlite");
const envKeys = ["HACKRF_WEBUI_DB_PATH", "HACKRF_WEBUI_SIMULATOR", "HACKRF_WEBUI_TOKEN", "NEXT_PUBLIC_HACKRF_WEBUI_TOKEN"] as const;
const previousEnv = envKeys.map((key) => process.env[key]);

before(() => {
  loader._load = function (request, ...args) {
    return request === "server-only" ? {} : originalLoad.call(this, request, ...args);
  };
  process.env.HACKRF_WEBUI_DB_PATH = dbPath;
  delete process.env.HACKRF_WEBUI_SIMULATOR;
  delete process.env.HACKRF_WEBUI_TOKEN;
  delete process.env.NEXT_PUBLIC_HACKRF_WEBUI_TOKEN;
});
after(() => {
  loader._load = originalLoad;
  envKeys.forEach((key, index) => {
    if (previousEnv[index] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[index];
  });
  rmSync(workspace, { recursive: true, force: true });
});

async function store() {
  assert.ok(existsSync("src/server/fm-history.ts"), "server FM history API is implemented");
  return import("../src/server/fm-history");
}

async function route() {
  assert.ok(existsSync("src/app/api/fm/history/route.ts"), "FM history GET route is implemented");
  return import("../src/app/api/fm/history/route");
}

const freqHz = 99_300_000;
const af1 = 90_100_000;
const af2 = 101_700_000;
const site = (key: string): FmSite => ({ key, label: "Bilbao, ES" });
const observation = (attrs: Partial<FmObservation> = {}): FmObservation => ({
  freqHz, at: 1_798_424_000_000, snrDb: 12, pi: null, ps: null, alternativeFrequenciesHz: [], ...attrs,
});
const scan = (where: FmSite, attrs: Partial<FmScan> = {}): FmScan => ({
  id: "scan-1", site: where, startedAt: 100, endedAt: 300, status: "complete", results: [], ...attrs,
});
const empty = (simulated = false): FmHistory => ({ simulated, stations: [], scans: [] });

// Separate fixture: safe to run alone or in a filtered suite; no DB may be created by reads.
test("GET and store reads do not create or migrate a database", async () => {
  const { GET } = await route();
  const { readFmHistory } = await store();
  const isolated = path.join(workspace, "read-only.sqlite");
  process.env.HACKRF_WEBUI_DB_PATH = isolated;
  try {
    const request = () => new Request("http://127.0.0.1/api/fm/history");
    assert.deepEqual(readFmHistory("local"), empty());
    const missing = await GET(request());
    assert.equal(missing.status, 200);
    assert.deepEqual(await missing.json(), empty());
    assert.equal(existsSync(isolated), false);

    const predecessor = new Database(isolated);
    try {
      predecessor.exec("CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES ('preserved')");
      const schemaBefore = predecessor.prepare("SELECT name FROM sqlite_schema ORDER BY name").all();
      const dataVersion = predecessor.pragma("data_version", { simple: true });
      const response = await GET(request());
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), empty());
      assert.deepEqual(predecessor.prepare("SELECT name FROM sqlite_schema ORDER BY name").all(), schemaBefore);
      assert.equal(predecessor.pragma("data_version", { simple: true }), dataVersion);
    } finally {
      predecessor.close();
    }
  } finally {
    process.env.HACKRF_WEBUI_DB_PATH = dbPath;
  }
});

test("history aggregates late signal readings and keeps PI-specific PS names and AF", async () => {
  const { recordFmObservation, readFmHistory } = await store();
  const where = site("city:aggregate");
  const keep = (attrs: Partial<FmObservation>) => recordFmObservation(where, observation(attrs));
  keep({ at: 300, snrDb: 11, pi: "e110", ps: "  Radio ", alternativeFrequenciesHz: [af2, af1, af1, freqHz] });
  keep({ at: 500, snrDb: null, pi: "E120", ps: null });
  keep({ at: 100, snrDb: 25.75, pi: "E110", ps: "Old", alternativeFrequenciesHz: [af1] });
  keep({ at: 240, snrDb: null, pi: "E110", ps: "Radio" });
  keep({ at: 600, snrDb: -3, ps: "No PI", alternativeFrequenciesHz: [af2] });
  keep({ at: 400, snrDb: null, pi: "E110", ps: null });
  keep({ at: 200, freqHz: 64_000_000, snrDb: null });
  assert.deepEqual(readFmHistory(where.key), {
    simulated: false,
    stations: [
      { freqHz: 64_000_000, firstAt: 200, lastAt: 200, bestSnrDb: null, identities: [] },
      { freqHz, firstAt: 100, lastAt: 600, bestSnrDb: 25.75, identities: [
        { pi: "E120", names: [], alternativeFrequenciesHz: [], firstAt: 500, lastAt: 500 },
        { pi: "E110", names: ["Radio", "Old"], alternativeFrequenciesHz: [af1, af2], firstAt: 100, lastAt: 400 },
      ] },
    ],
    scans: [],
  });
});

test("PS retention is bounded, deduplicated and ordered by observation time", async () => {
  const { recordFmObservation, readFmHistory } = await store();
  const where = site("city:names");
  for (let index = 1; index <= 12; ++index) {
    recordFmObservation(where, observation({ at: index, pi: "E130", ps: `Name ${index}` }));
  }
  recordFmObservation(where, observation({ at: 100, pi: "E130", ps: "Name 5" }));
  recordFmObservation(where, observation({ at: 1, pi: "E130", ps: "Late old" }));
  assert.deepEqual(readFmHistory(where.key).stations[0].identities[0].names,
    ["Name 5", "Name 12", "Name 11", "Name 10", "Name 9", "Name 8", "Name 7", "Name 6"]);
});

test("invalid core readings throw without creating station or scan records", async () => {
  const { recordFmObservation, readFmHistory, saveFmScan } = await store();
  const where = site("city:validation");
  for (const invalid of [
    { freqHz: 63_999_999 }, { freqHz: 108_000_001 }, { freqHz: 99_300_000.1 },
    { at: -1 }, { at: 2.5 }, { at: 8.64e15 + 1 }, { snrDb: Infinity }, { snrDb: NaN }, { pi: "E13Z" },
  ]) {
    assert.throws(() => recordFmObservation(where, observation(invalid)));
  }
  for (const invalidSite of [{ ...where, key: "../private" }, { ...where, key: "site\n" },
    { ...where, label: "  " }, { ...where, label: "A".repeat(97) }, { ...where, label: "Bilbao\nSpain" }]) {
    assert.throws(() => recordFmObservation(invalidSite, observation()));
  }
  assert.throws(() => readFmHistory("site\n"));
  assert.throws(() => saveFmScan(scan(where, { startedAt: 400 })));
  assert.throws(() => saveFmScan(scan(where, { results: [observation({ at: 200 }), observation({ at: 99 })] })));
  assert.throws(() => saveFmScan(scan(where, { results: [observation({ at: 200 }), observation({ at: 250, freqHz: 1 })] })));
  assert.deepEqual(readFmHistory(where.key), empty());
});

test("scan results are scoped, projected and merged once per confirmed frequency", async () => {
  const { readFmHistory, saveFmScan } = await store();
  const where = site("city:scan");
  const source = observation({ at: 240, pi: "E140", ps: " FM 140 ", alternativeFrequenciesHz: [
    af2, af2, 87_500_000, 99_350_000, -123, freqHz, af1, Infinity,
  ] });
  const save = scan({ ...where, ...{ latitude: 43.26, longitude: -2.94 } }, { status: "cancelled", results: [
    observation({ at: 190, pi: "E141", ps: "Stale PI" }),
    { ...source, ...{ radioText: "Never persist", title: "Never persist", catalogName: "Never persist" } },
    observation({ at: 240, freqHz: 98_200_000, ps: "No PI", alternativeFrequenciesHz: [af2] }),
    observation({ at: 200, freqHz: 98_300_000, pi: "E142", ps: "Long RadioText" }),
  ] });
  saveFmScan(save);
  saveFmScan(save);
  const history = readFmHistory(where.key);
  assert.deepEqual(history.scans, [scan(where, { status: "cancelled", results: [
    observation({ at: 240, freqHz: 98_200_000 }),
    observation({ at: 200, freqHz: 98_300_000, pi: "E142" }),
    { ...source, ps: "FM 140", alternativeFrequenciesHz: [af1, af2] },
  ] })]);
  assert.deepEqual(history.stations.map(({ freqHz, identities }) => [freqHz, identities.map(({ pi }) => pi)]),
    [[98_200_000, []], [98_300_000, ["E142"]], [freqHz, ["E140"]]]);
  assert.deepEqual(readFmHistory("city:another-scan"), empty());
});

test("the last 20 scans include partial scans and are retained independently per site and mode", async () => {
  const { recordFmObservation, readFmHistory, saveFmScan } = await store();
  const where = site("city:retention");
  const other = site("city:retention-neighbor");
  const numberedScan = (owner: FmSite, number: number) => scan(owner, {
    id: `number-${number}`, startedAt: number * 100, endedAt: number * 100 + 50,
    status: number % 3 === 0 ? "complete" : number % 3 === 1 ? "cancelled" : "failed",
    results: [observation({ at: number * 100 + 10, freqHz: number === 1 ? 97_700_000 : freqHz })],
  });
  saveFmScan(numberedScan(other, 25));
  for (let number = 25; number >= 1; --number) saveFmScan(numberedScan(where, number));
  const real = readFmHistory(where.key);
  assert.deepEqual(real.scans, Array.from({ length: 20 }, (_, i) => numberedScan(where, 25 - i)));
  assert.deepEqual(real.stations.map((station) => station.freqHz), [97_700_000, freqHz]);
  assert.deepEqual(readFmHistory(other.key).scans, [numberedScan(other, 25)]);

  process.env.HACKRF_WEBUI_SIMULATOR = "true";
  try {
    assert.deepEqual(readFmHistory(where.key), empty(true));
    saveFmScan(numberedScan(where, 25));
    recordFmObservation(where, observation({ pi: "E150" }));
    assert.deepEqual(readFmHistory(where.key).scans, [numberedScan(where, 25)]);
    assert.deepEqual(readFmHistory(where.key).stations[0].identities.map(({ pi }) => pi), ["E150"]);
    assert.deepEqual(readFmHistory(other.key), empty(true));
  } finally {
    delete process.env.HACKRF_WEBUI_SIMULATOR;
  }
  assert.deepEqual(readFmHistory(where.key), real);
});

test("history GET uses sensitive auth, validates sites and serves the exact no-store payload", async () => {
  const api = await route();
  const { recordFmObservation, readFmHistory } = await store();
  const { GET } = api;
  const where = site("city:api.es,es-_9");
  const endpoint = "http://127.0.0.1/api/fm/history";
  const query = `?site=${encodeURIComponent(where.key)}`;
  const request = (suffix = "", init?: RequestInit) => new Request(endpoint + suffix, init);
  const check = (response: Response, status: number) => {
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
  };
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(method in api, false);
  check(await api.HEAD(request(query, { method: "HEAD" })), 405);
  check(await api.OPTIONS(request(query, { method: "OPTIONS" })), 405);
  check(await GET(new Request("http://192.0.2.1/api/fm/history")), 403);

  recordFmObservation(site("local"), observation({ freqHz: 100_100_000 }));
  recordFmObservation(where, observation({ pi: "E160" }));
  process.env.HACKRF_WEBUI_TOKEN = "fixture-token";
  const reader = new Database(dbPath, { readonly: true });
  try {
    const dataVersion = reader.pragma("data_version", { simple: true });
    check(await GET(request(query)), 401);
    check(await GET(request(`${query}&apiToken=fixture-token`)), 401);
    check(await GET(request(query, { headers: { authorization: "Bearer wrong" } })), 403);
    const authorized = { headers: { authorization: "Bearer fixture-token" } };
    for (const invalid of ["?site=", "?site=..%2Fprivate", "?site=local%0A", `?site=${"A".repeat(129)}`, "?site=local&site=x"]) {
      check(await GET(request(invalid, authorized)), 400);
    }
    const local = await GET(request("", authorized));
    check(local, 200);
    assert.deepEqual(await local.json(), readFmHistory("local"));
    const response = await GET(request(query, authorized));
    check(response, 200);
    assert.deepEqual(await response.json(), readFmHistory(where.key));
    assert.equal(reader.pragma("data_version", { simple: true }), dataVersion);

    process.env.HACKRF_WEBUI_SIMULATOR = "1";
    const simulated = await GET(request(query + "&simulated=false", authorized));
    check(simulated, 200);
    assert.deepEqual(await simulated.json(), empty(true));
  } finally {
    delete process.env.HACKRF_WEBUI_SIMULATOR;
    delete process.env.HACKRF_WEBUI_TOKEN;
    reader.close();
  }
});
