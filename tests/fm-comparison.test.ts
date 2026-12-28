import assert from "node:assert/strict";
import { test } from "node:test";
import type { FmObservation, FmScan } from "../src/lib/fm-survey";

const site = { key: "city:test", label: "Test city" };
const observation = (freqHz: number, snrDb: number | null, pi: string | null, ps: string | null = null): FmObservation => ({
  freqHz, at: 1, snrDb, pi, ps, alternativeFrequenciesHz: [],
});
const scan = (id: string, results: FmObservation[], overrides: Partial<FmScan> = {}): FmScan => ({
  id, site, startedAt: 1, endedAt: 2, status: "complete", results, ...overrides,
});

// A missing comparison API is the initial RED; preserve its original assertion.
const candidates = import("../src/lib/fm-comparison").catch((error: NodeJS.ErrnoException) => {
  if (error.code === "ERR_MODULE_NOT_FOUND" && error.message.includes("/src/lib/fm-comparison")) return null;
  throw error;
});

async function getComparison() {
  const api = await candidates;
  assert.ok(api?.compareFmScans, "the completed-scan comparison boundary is missing");
  return api.compareFmScans;
}

test("compares the exact union of measured frequencies in ascending order", async () => {
  const compareFmScans = await getComparison();
  const removed = observation(91_900_000, 24, "1313");
  const added = observation(90_200_000, 18, "2222");
  const before = observation(99_100_000, 20, "1234", "ONE");
  const after = observation(99_100_000, 24.5, "4321", "TWO");
  const near = observation(90_201_000, null, null);
  assert.deepEqual(compareFmScans(scan("old", [before, near, removed]), scan("new", [after, added])), [
    { freqHz: added.freqHz, presence: "added", before: null, after: added, piChanged: false, snrDeltaDb: null },
    { freqHz: near.freqHz, presence: "missing", before: near, after: null, piChanged: false, snrDeltaDb: null },
    { freqHz: removed.freqHz, presence: "missing", before: removed, after: null, piChanged: false, snrDeltaDb: null },
    { freqHz: before.freqHz, presence: "both", before, after, piChanged: true, snrDeltaDb: 4.5 },
  ]);
});

test("does not infer PI changes from a missing PI or a changed service name", async () => {
  const compareFmScans = await getComparison();
  const before = scan("old", [observation(101_000_000, 0, "1234", "ONE"), observation(105_000_000, 10, null)]);
  const after = scan("new", [observation(101_000_000, -2, "1234", "TWO"), observation(105_000_000, null, "1234")]);
  assert.deepEqual(compareFmScans(before, after)?.map(({ piChanged, snrDeltaDb }) => [piChanged, snrDeltaDb]), [[false, -2], [false, null]]);
  assert.deepEqual(compareFmScans(after, before)?.map(({ piChanged, snrDeltaDb }) => [piChanged, snrDeltaDb]), [[false, 2], [false, null]]);
});

test("refuses partial, failed, foreign-site and identical scans", async () => {
  const compareFmScans = await getComparison();
  const before = scan("old", []);
  for (const other of [
    scan("cancelled", [], { status: "cancelled" }), scan("failed", [], { status: "failed" }),
    scan("foreign", [], { site: { key: "foreign", label: site.label } }), { ...before },
  ]) {
    assert.equal(compareFmScans(before, other), null);
    assert.equal(compareFmScans(other, before), null);
  }
  assert.deepEqual(compareFmScans(before, scan("new", [])), []);
});
