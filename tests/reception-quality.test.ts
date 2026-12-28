import assert from "node:assert/strict";
import test from "node:test";
import { estimateFmQuality, findFmSignal, validGainProfile } from "@/lib/reception-quality";
import { createSimulatedSpectrumFrame } from "@/server/hackrf-simulator";
import type { SpectrumFrame } from "@/lib/types";

const now = Date.parse("2026-09-11T08:13:52Z");
const updatedAt = new Date(now).toISOString();
const freq = 99_900_000;
const level = { rms: 100, peak: 32000, rf: 12.8, updatedAt, clipped: 1, samples: 10000 };
function frame(...offsets: number[]): SpectrumFrame {
  const bins = Array.from({ length: 128 }, (_, i) => offsets.some((x) => Math.abs((i - 64) * 15625 - x) <= 46000) ? 1 : 0.5);
  return { bins, centerFreqHz: freq, spanHz: 2_000_000, peakIndex: bins.indexOf(1), updatedAt };
}

test("FM measures digital channel RMS, relative spectral noise and raw IQ rail hits, never audio peaks", () => {
  const q = estimateFmQuality(frame(0), level, freq, now)!;
  assert.ok(Math.abs(q.levelDbfs! + 20) < .001);
  assert.equal(q.noiseDb, -36);
  assert.ok(q.snrDb! > 28 && q.snrDb! < 36);
  assert.equal(q.clipRate, .0001);
  assert.equal(estimateFmQuality(frame(), { ...level, clipped: 0 }, freq, now)?.clipRate, 0);
  assert.equal(estimateFmQuality(frame(), { ...level, samples: undefined }, freq, now)?.clipRate, null);
  assert.equal(estimateFmQuality(frame(), level, freq, now)?.snrDb, null);
});

test("never combine stale, incomplete or other-channel evidence", () => {
  for (const f of [null, frame(0), { ...frame(0), bins: [0.2, 1] }, { ...frame(0), updatedAt: "bad" }]) {
    assert.equal(estimateFmQuality(f, level, freq, now + 2000), null);
  }
  assert.equal(estimateFmQuality(frame(0), level, freq + 100000, now), null);
  assert.equal(estimateFmQuality(frame(0), { ...level, updatedAt: new Date(now - 2000).toISOString() }, freq, now)?.levelDbfs, null);
  assert.equal(estimateFmQuality({ ...frame(0), bins: Array(128).fill(0) }, level, freq, now)?.noiseDb, null);
});

test("seek uses occupied bandwidth in fresh WFM frames, not a catalog, centre tail or offset-tuning spur", () => {
  const older = (f: SpectrumFrame) => ({ ...f, updatedAt: new Date(now - 300).toISOString() });
  const frames = [older(frame(0, -400000, 600000)), frame(0, -400000, 600000), frame(0)];
  assert.equal(findFmSignal(frames, freq, 1, now), 100_500_000);
  assert.equal(findFmSignal(frames, freq, -1, now), 99_500_000);
  assert.equal(findFmSignal(frames, freq, 1, now + 2000), null);
  const spur = frame(0);
  spur.bins[80] = 1;
  assert.equal(findFmSignal([older(spur), spur], freq, 1, now), null);
  assert.equal(findFmSignal([older(frame(0, 400000)), frame(0)], freq, 1, now), null);
  assert.equal(findFmSignal([frame(0, 400000)], freq, 1, now), null);
  const f = createSimulatedSpectrumFrame(freq, "wfm", now);
  assert.equal(findFmSignal([f, f], freq, 1, now), null);
  assert.equal(findFmSignal([older(f), f], freq, 1, now), 100_500_000);
});

test("gain presets reject corrupt, out-of-range and off-step values", () => {
  const preset = { name: "Kitchen", lna: 24, vga: 20, audioGain: 1 };
  assert.ok(validGainProfile(preset));
  for (const patch of [{ name: "" }, { lna: 48 }, { lna: 23 }, { vga: 1 }, { vga: -2 }, { audioGain: NaN }]) {
    assert.equal(validGainProfile({ ...preset, ...patch }), false);
  }
});
