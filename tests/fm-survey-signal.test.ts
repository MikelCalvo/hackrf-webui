import assert from "node:assert/strict";
import { test } from "node:test";
import * as quality from "@/lib/reception-quality";
import { createSimulatedSpectrumFrame } from "@/server/hackrf-simulator";
import type { SpectrumFrame } from "@/lib/types";

const now = 1800000000000;
const center = 99_900_000;
function frame(hz: number, when: number, ...offsets: number[]): SpectrumFrame {
  const bins = Array.from({ length: 128 }, (_, i) => offsets.some((x) => Math.abs((i - 64) * 15625 - x) <= 46000) ? 1 : .40);
  return { bins, centerFreqHz: hz, spanHz: 2_000_000, peakIndex: bins.indexOf(1), updatedAt: new Date(when).toISOString() };
}
const frames = (hz: number, ...offsets: number[]) => [0, 300, 600].map((t) => frame(hz, now - t, ...offsets));

test("survey finds every persistent FM lobe including center, excluding LO and adjacent noise", () => {
  assert.equal(typeof quality.fmCandidates, "function");
  const window = frames(center, -400000, 0, 250000, 500000);
  assert.deepEqual(quality.fmCandidates(window, center, now), [99500000, center, 100400000]);
  assert.deepEqual(quality.fmCandidates([window[0], window[0], window[0]], center, now), []);
  assert.deepEqual(quality.fmCandidates(window, center + 100000, now), []);
  assert.deepEqual(quality.fmCandidates(window, center, now + 1600), []);
  assert.deepEqual(quality.fmCandidates(frames(center), center, now), []);
  const spike = frames(center);
  for (const f of spike) f.bins[64] = 1;
  assert.deepEqual(quality.fmCandidates(spike, center, now), []);
  assert.deepEqual(quality.fmCandidates([window[0], ...spike], center, now), []);
});

test("sweep covers both limits and the fixed virtual transmitters without duplicates", () => {
  assert.equal(typeof quality.fmCandidates, "function");
  const covered = new Set<number>();
  const signals = new Set<number>();
  for (const hz of quality.FM_SCAN_CENTERS) {
    assert.ok(hz >= 87500000 && hz <= 108000000);
    for (let freq = 87500000; freq <= 108000000; freq += 100000) {
      if (Math.abs(freq - hz) > 550000) continue;
      if (quality.fmCandidates(frames(hz, freq - hz), hz, now).includes(freq)) covered.add(freq);
    }
    const group = [0, 300, 600].map((t) => createSimulatedSpectrumFrame(hz, "wfm", now - t));
    quality.fmCandidates(group, hz, now).forEach((value) => signals.add(value));
  }
  assert.equal(covered.size, 206);
  assert.deepEqual([...signals].sort((a,b) => a-b), Array.from({ length: 34 }, (_,i) => 87900000 + 600000*i));
});
