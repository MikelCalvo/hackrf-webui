import assert from "node:assert/strict";
import test from "node:test";

import { ReplayRing } from "../public/fm-replay.js";
import {
  FM_REPLAY_DEFAULT_SECONDS,
  clipFileName,
  encodeWavPcm16,
  formatReplayOffset,
  parseReplayPreference,
} from "@/lib/fm-replay";

const BLOCK = 4;

/** Feed one block whose samples all equal `value` and return what the listener hears. */
function step(ring: InstanceType<typeof ReplayRing>, value: number | null): number[] {
  const output = new Float32Array(BLOCK);
  ring.process(value === null ? undefined : new Float32Array(BLOCK).fill(value), output);
  return [...output].map((sample) => Math.round(sample * 100) / 100);
}

const block = (value: number) => new Array(BLOCK).fill(value);

test("live audio passes straight through and is not delayed", () => {
  const ring = new ReplayRing(BLOCK * 8);
  assert.deepEqual(step(ring, 0.1), block(0.1));
  assert.deepEqual(step(ring, 0.2), block(0.2));
  assert.deepEqual(ring.status(), {
    written: BLOCK * 2, behind: 0, available: BLOCK * 2, capacity: BLOCK * 8, paused: false, live: true,
  });
});

test("pausing keeps recording and resuming continues from the first unheard block", () => {
  const ring = new ReplayRing(BLOCK * 8);
  step(ring, 0.1);
  step(ring, 0.2);
  ring.pause();
  assert.deepEqual(step(ring, 0.3), block(0), "paused output is silent");
  assert.equal(ring.status().paused, true);
  assert.equal(ring.status().behind, BLOCK, "the unheard block is waiting");
  ring.play();
  assert.deepEqual(step(ring, 0.4), block(0.3));
  assert.deepEqual(step(ring, 0.5), block(0.4));
  assert.deepEqual(ring.status().behind, BLOCK, "the delay stays constant while playing");
  assert.equal(ring.status().live, false);
});

test("returning to live drops the delay immediately", () => {
  const ring = new ReplayRing(BLOCK * 8);
  step(ring, 0.1);
  ring.pause();
  step(ring, 0.2);
  step(ring, 0.3);
  ring.goLive();
  assert.deepEqual(step(ring, 0.4), block(0.4));
  assert.deepEqual(ring.status().behind, 0);
  assert.equal(ring.status().paused, false);
  assert.equal(ring.status().live, true);
});

test("seeking replays earlier audio, clamps to what is buffered and snaps forward to live", () => {
  const ring = new ReplayRing(BLOCK * 8);
  for (const value of [0.1, 0.2, 0.3, 0.4]) step(ring, value);
  ring.seekBehind(BLOCK * 2);
  assert.deepEqual(step(ring, 0.5), block(0.3));
  assert.deepEqual(step(ring, 0.6), block(0.4));

  ring.seekBehind(BLOCK * 100);
  assert.equal(ring.status().behind, ring.status().available, "cannot seek before the oldest sample");
  assert.deepEqual(step(ring, 0.7), block(0.1));

  ring.seekBehind(0);
  assert.equal(ring.status().live, true);
  assert.deepEqual(step(ring, 0.8), block(0.8));
});

test("a long pause never exceeds the buffer: the playhead is pushed to the oldest audio", () => {
  const ring = new ReplayRing(BLOCK * 3);
  step(ring, 0.1);
  ring.pause();
  for (const value of [0.2, 0.3, 0.4, 0.5, 0.6]) step(ring, value);
  assert.deepEqual(ring.status().available, BLOCK * 3);
  assert.deepEqual(ring.status().behind, BLOCK * 3);
  ring.play();
  assert.deepEqual(step(ring, 0.7), block(0.4), "0.2 and 0.3 were overwritten; 0.4 is the oldest audio left");
  assert.deepEqual(step(ring, 0.8), block(0.5));
  assert.equal(ring.status().behind, BLOCK * 3, "the full buffer stays usable as delay");
});

test("a delayed listener catches up when the source stops delivering audio", () => {
  const ring = new ReplayRing(BLOCK * 8);
  step(ring, 0.1);
  ring.pause();
  step(ring, 0.2);
  ring.play();
  assert.deepEqual(step(ring, null), block(0.2));
  assert.equal(ring.status().written, BLOCK * 2, "silence from a stalled source is not recorded");
  assert.equal(ring.status().live, true);
  assert.deepEqual(step(ring, null), block(0));
});

test("changing the buffer length keeps the most recent audio", () => {
  const ring = new ReplayRing(BLOCK * 4);
  for (const value of [0.1, 0.2, 0.3, 0.4, 0.5]) step(ring, value);
  ring.setCapacity(BLOCK * 2);
  assert.deepEqual(ring.status().available, BLOCK * 2);
  ring.seekBehind(BLOCK * 2);
  assert.deepEqual(step(ring, 0.6), block(0.4));

  ring.setCapacity(BLOCK * 6);
  assert.equal(ring.status().capacity, BLOCK * 6);
  ring.seekBehind(BLOCK * 100);
  assert.deepEqual(step(ring, 0.7), block(0.5), "growing does not invent audio that was already dropped");
});

test("reset forgets the previous station", () => {
  const ring = new ReplayRing(BLOCK * 4);
  step(ring, 0.1);
  ring.pause();
  step(ring, 0.2);
  ring.reset();
  assert.deepEqual(ring.status(), {
    written: 0, behind: 0, available: 0, capacity: BLOCK * 4, paused: false, live: true,
  });
  assert.deepEqual(step(ring, 0.3), block(0.3));
});

test("clips copy 16-bit samples across the wrap point and clamp to buffered audio", () => {
  const ring = new ReplayRing(BLOCK * 3);
  for (const value of [0.1, 0.2, 0.3, 0.4, 0.5]) step(ring, value);
  const clip = ring.copy(BLOCK * 2, BLOCK * 4);
  assert.equal(clip.length, BLOCK * 2);
  assert.deepEqual([...clip].map((sample) => Math.round(sample / 327.67) / 100), [...block(0.3), ...block(0.4)]);
  assert.equal(ring.copy(0, BLOCK * 99).length, BLOCK * 3, "only buffered audio can be copied");
  assert.equal(ring.copy(BLOCK * 4, BLOCK * 2).length, 0);
});

test("loud input is clipped instead of wrapping around", () => {
  const ring = new ReplayRing(BLOCK * 2);
  step(ring, 1.7);
  step(ring, -1.7);
  assert.deepEqual([...ring.copy(0, BLOCK * 2)], [...block(32767), ...block(-32767)]);
});

test("a jump fades in so the listener does not hear a click", () => {
  const ring = new ReplayRing(BLOCK * 8, { fadeFrames: BLOCK });
  step(ring, 0.8);
  step(ring, 0.8);
  ring.seekBehind(BLOCK * 2);
  const output = new Float32Array(BLOCK);
  ring.process(new Float32Array(BLOCK).fill(0.8), output);
  assert.equal(output[0], 0);
  assert.ok(output[1] > 0 && output[1] < output[2] && output[2] < output[3] && output[3] < 0.8);
  assert.deepEqual(step(ring, 0.8), block(0.8));
});

test("replay preference accepts 30 s to 5 min and falls back to the default", () => {
  assert.equal(FM_REPLAY_DEFAULT_SECONDS, 120);
  assert.equal(parseReplayPreference(null), 120);
  assert.equal(parseReplayPreference('{"seconds":300}'), 300);
  assert.equal(parseReplayPreference('{"seconds":30}'), 30);
  assert.equal(parseReplayPreference('{"seconds":5}'), 30);
  assert.equal(parseReplayPreference('{"seconds":9000}'), 300);
  assert.equal(parseReplayPreference('{"seconds":"60"}'), 120);
  assert.equal(parseReplayPreference("not json"), 120);
});

test("replay offset is shown as LIVE or as time behind live", () => {
  assert.equal(formatReplayOffset(0), "LIVE");
  assert.equal(formatReplayOffset(0.4), "LIVE");
  assert.equal(formatReplayOffset(18), "−0:18");
  assert.equal(formatReplayOffset(125.6), "−2:06");
});

test("clip file names carry the frequency and the local start time", () => {
  assert.equal(
    clipFileName(99.9, new Date(2026, 11, 28, 3, 5, 7)),
    "fm-99.900MHz-20261228-030507.wav",
  );
});

test("WAV export writes a valid mono 16-bit header followed by the samples", () => {
  const wav = encodeWavPcm16([Int16Array.of(1, -2), Int16Array.of(3)], 48_000);
  const view = new DataView(wav);
  const tag = (offset: number) => String.fromCharCode(...new Uint8Array(wav, offset, 4));
  assert.equal(wav.byteLength, 44 + 6);
  assert.equal(tag(0), "RIFF");
  assert.equal(view.getUint32(4, true), 36 + 6);
  assert.equal(tag(8), "WAVE");
  assert.equal(tag(12), "fmt ");
  assert.equal(view.getUint16(20, true), 1, "PCM");
  assert.equal(view.getUint16(22, true), 1, "mono");
  assert.equal(view.getUint32(24, true), 48_000);
  assert.equal(view.getUint32(28, true), 96_000, "byte rate");
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(tag(36), "data");
  assert.equal(view.getUint32(40, true), 6);
  assert.deepEqual([view.getInt16(44, true), view.getInt16(46, true), view.getInt16(48, true)], [1, -2, 3]);
});
