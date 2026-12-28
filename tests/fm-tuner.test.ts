import { test } from "node:test";
import assert from "node:assert/strict";
import { dialHz, dialMove, dialText, dialMarks } from "@/lib/fm-tuner";

test("FM tuning is exact in Hz and preserves 50 kHz steps, including the edges", () => {
  assert.equal(dialHz("99,95"), 99950000);
  assert.equal(dialHz("64"), 64000000);
  assert.equal(dialHz("108.000"), 108000000);
  assert.equal(dialText(99950000), "99.95");
  assert.equal(dialText(99900000), "99.90");
  assert.equal(dialText(99900125), "99.900125");
  for (const bad of ["108.001", "63.999", "1e2", "99.9.9", "99,5 MHz", ""]) assert.equal(dialHz(bad), null);
  assert.equal(dialMove(99950000, 50_000, 1), 100000000);
  assert.equal(dialMove(99950000, 200_000, -1), 99750000);
  assert.equal(dialMove(107950000, 100000, 1), 108000000);
  assert.equal(dialMove(64000000, 100000, -1), 64000000);
});

test("markers include nearby favorites even when they aren't in the catalog", () => {
  const marks = dialMarks(99900000, [{ freqMhz: 99.9 }, { freqMhz: 99.9 }, { freqMhz: 87.6 }], [99900000, 100050000]);
  assert.deepEqual(marks, [{ hz: 99900000, favorite: true }, { hz: 100050000, favorite: true }]);
});
