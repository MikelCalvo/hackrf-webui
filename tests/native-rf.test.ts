import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { parseSpectrumFrameLine } from "@/server/spectrum-telemetry";
import { estimateFmQuality } from "@/lib/reception-quality";

test("native WFM DSP measures IQ rails before gain and resets counters every report", (t) => {
  const flags = spawnSync("pkg-config", ["--cflags", "--libs", "libhackrf"], { encoding: "utf8" });
  if (flags.status !== 0 || spawnSync("cc", ["--version"]).status !== 0) {
    return t.skip("Native test needs a C compiler and libhackrf headers, not a radio");
  }
  const dir = mkdtempSync(path.join(tmpdir(), "wfm-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, "receiver");
  execFileSync("cc", ["-std=c11", "-O2", "tests/native-rf.c", "-o", exe, ...flags.stdout.trim().split(/\s+/), "-lm"]);
  for (const offset of [-125000, 125000]) {
    const tone = spawnSync(exe, [String(offset)], { encoding: "utf8", timeout: 5000 });
    assert.equal(tone.status, 0, tone.stderr);
    const peak = parseSpectrumFrameLine(tone.stderr.trim().split("\n")[3])!;
    assert.equal(peak.peakIndex, 64 + offset / 15625, "lower frequencies belong to the left of the dial");
    assert.ok(Math.abs((peak.wfmOffsetHz ?? Infinity) - offset) < 1000, "measure the signed WFM carrier offset");
  }
  const dsp = spawnSync(exe, [], { encoding: "utf8", timeout: 5000 });
  assert.equal(dsp.status, 0, dsp.stderr);
  assert.equal(dsp.stdout, "");
  const lines = dsp.stderr.trim().split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /rf=32\.\d+ clipped=2 samples=20004$/);
  assert.match(lines[2], /rf=32\.\d+ clipped=0 samples=20000$/);
  const frame = parseSpectrumFrameLine(lines[3])!;
  assert.equal(frame.peakIndex, frame.bins.length / 2);
  assert.equal(frame.centerFreqHz, 99_900_000);
  assert.ok(Math.abs(frame.wfmOffsetHz ?? Infinity) < 1000);
  assert.equal(frame.bins.length, 128);
  const legacy = lines[3].split(" wfmOffsetHz=")[0];
  assert.equal(parseSpectrumFrameLine(legacy)?.wfmOffsetHz, undefined);
  assert.equal(parseSpectrumFrameLine(`${legacy} wfmOffsetHz=oops`), null);
  const q = estimateFmQuality(frame, null, frame.centerFreqHz, Date.parse(frame.updatedAt));
  assert.equal(q?.noiseDb, null, "below the DFT floor is not measurable noise");
});
