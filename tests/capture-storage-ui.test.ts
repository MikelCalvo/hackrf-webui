import assert from "node:assert/strict";
import test from "node:test";

const implementation: string = "../src/lib/capture-storage-presentation";

test("estimates PCM WAV and interleaved I/Q at the documented rates", async () => {
  const { recordingHours } = await import(implementation);
  assert.deepEqual(recordingHours(14_760_000_000), { wav: 41, wavIq: 1 });
  assert.deepEqual(recordingHours(0), { wav: 0, wavIq: 0 });
  assert.equal(recordingHours(null), null);
});

test("only finite, non-negative GiB thresholds in range are accepted", async () => {
  const { parseStorageThreshold } = await import(implementation);
  for (const input of [null, "", " ", "-1", "1e9", "NaN", "Infinity", "2GiB", "0x10", "1,5", "10001"]) {
    assert.equal(parseStorageThreshold(input), null);
  }
  assert.equal(parseStorageThreshold("0"), 0);
  assert.equal(parseStorageThreshold("1.5"), 1.5);
  assert.equal(parseStorageThreshold("10000"), 10000);
});
