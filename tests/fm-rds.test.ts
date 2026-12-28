import assert from "node:assert/strict";
import test from "node:test";

import { FmRdsDecoder } from "@/server/fm-rds";

const FREQ = 99_900_000;
const PI = 0xe123;
const OTHER_PI = 0xa2fe;
const T = 1_770_000_000_000;

function ascii(text: string): number[] {
  return [...text].map((char) => char.charCodeAt(0));
}

function word(high: number, low: number): number {
  return high * 256 + low;
}

function group(type: number, versionB = false, details = 0, c = 0, d = 0, pi = PI, pty = 10) {
  return [pi, (type << 12) | (versionB ? 0x800 : 0) | (pty << 5) | details, versionB ? pi : c, d];
}

function ps(address: number, chars: string | number[], versionB = false, af = [205, 205], pi = PI) {
  const [a, b] = typeof chars === "string" ? ascii(chars) : chars;
  return group(0, versionB, address, word(af[0], af[1]), word(a, b), pi);
}

function rt(address: number, bytes: string | number[], { ab = false, versionB = false, pi = PI } = {}) {
  const [a = 32, b = 32, c = 32, d = 32] = typeof bytes === "string" ? ascii(bytes) : bytes;
  return group(2, versionB, address | (ab ? 16 : 0), word(a, b), versionB ? word(a, b) : word(c, d), pi);
}

function af(high: number, low: number) {
  return ps(0, "  ", false, [high, low]);
}

function oda(type = 11, aid = 0x4bd7, versionB = false) {
  return group(3, false, 2 * type + Number(versionB), 0, aid);
}

type Tag = readonly [type: number, start: number, endInclusive: number];

// Pack the Annex A fields by width in over-the-air order, independent of the decoder masks.
function tag(first: Tag, second: Tag = [0, 0, 0], { toggle = false, running = true, type = 11 } = {}) {
  const marker = ([cls, start, end]: Tag, width: number) =>
    [[cls, 6], [start, 6], [end - start, width]];
  const fields = [[Number(toggle), 1], [Number(running), 1], ...marker(first, 6), ...marker(second, 5)];
  const payload = fields.reduce((bits, [value, width]) => bits * 2 ** width + value, 0);
  return group(type, false, Math.floor(payload / 2 ** 32), (payload >>> 16) & 0xffff, payload & 0xffff);
}

function feed(decoder: FmRdsDecoder, groups: number[][], start = T): void {
  groups.forEach((blocks, index) => decoder.ingest(blocks, start + index));
}

function station(): FmRdsDecoder {
  const decoder = new FmRdsDecoder();
  feed(decoder, [group(1), group(1)]);
  assert.equal(decoder.snapshot(FREQ, T + 1)?.pi, "E123");
  return decoder;
}

function metadata(decoder: FmRdsDecoder, time = T + 100) {
  const { radioText, title, artist } = decoder.snapshot(FREQ, time)!;
  return { radioText, title, artist };
}

test("confirms PI only after two valid matching groups and decodes European PTY", () => {
  const decoder = new FmRdsDecoder();
  decoder.ingest(group(15, true, 0, 0, 0, PI, 16), T);
  assert.equal(decoder.snapshot(FREQ, T), null);
  decoder.ingest(group(15, true, 0, 0, 0, PI, 16), T + 1);
  assert.deepEqual(decoder.snapshot(FREQ, T + 1), {
    freqHz: FREQ,
    updatedAt: new Date(T + 1).toISOString(),
    pi: "E123",
    ps: null,
    radioText: null,
    pty: 16,
    ptyLabel: "Weather",
    alternativeFrequenciesHz: [],
    title: null,
    artist: null,
  });
  for (const [pty, ptyLabel] of [[2, "Current Affairs"], [29, "Documentary"], [31, "Alarm"]] as const) {
    decoder.ingest(group(1, false, 0, 0, 0, PI, pty), T + pty);
    assert.equal(decoder.snapshot(FREQ, T + pty)?.ptyLabel, ptyLabel);
  }
});

test("ingest reports acceptance separately from the retained live PI, including timestamp ties", () => {
  const decoder = station();
  const now = T + 1;
  assert.equal(decoder.ingest([PI, 0x800, OTHER_PI, 0], now), false);
  assert.equal(decoder.ingest([0x0123, 0, 0, 0], now), false);
  assert.equal(decoder.ingest(group(1), T), false);
  assert.equal(decoder.snapshot(FREQ, now)?.pi, "E123");
  assert.equal(decoder.ingest(group(1), now), true);
  assert.equal(decoder.ingest(group(1, false, 0, 0, 0, OTHER_PI), now), true);
  assert.equal(decoder.snapshot(FREQ, now), null, "accepted is not yet confirmed");
});

test("does not refresh PI freshness with rejected groups or stale timestamps", () => {
  const decoder = station();
  const sparse = group(1);
  delete sparse[3];
  const invalid = [
    [PI, 0], [...group(1), 0], [PI, 0, 0, NaN], [PI, 0, 0, Infinity], sparse,
    [PI, 0, 1.5, 0], [PI, 0, 0, 0x10000], [PI, 0, -1, 0], [PI, 0x800, OTHER_PI, 0],
    group(1, false, 0, 0, 0, 0), group(1, false, 0, 0, 0, 0x0123),
  ];
  feed(decoder, invalid, T + 4_000);
  decoder.ingest(group(1), Infinity);
  decoder.ingest(group(1), T - 1);
  assert.equal(decoder.snapshot(FREQ, T + 6_001)?.updatedAt, new Date(T + 1).toISOString());
  assert.equal(decoder.snapshot(FREQ, T + 6_002), null);
  decoder.ingest(group(1), T + 6_003);
  assert.equal(decoder.snapshot(FREQ, T + 6_003), null);
  decoder.ingest(group(1), T + 6_004);
  assert.equal(decoder.snapshot(FREQ, T + 6_004)?.pi, "E123");
});

test("ingest also expires stale PI confirmation without intervening snapshot", () => {
  const decoder = new FmRdsDecoder();
  decoder.ingest(group(1), T);
  decoder.ingest(group(1), T + 6_001);
  assert.equal(decoder.snapshot(FREQ, T + 6_001), null);
  decoder.ingest(group(1), T + 6_002);
  assert.equal(decoder.snapshot(FREQ, T + 6_002)?.pi, "E123");
});

test("confirms two complete PS rounds, without duplicating C-prime, and decodes RDS accents", () => {
  const decoder = new FmRdsDecoder();
  const segments = [ps(0, "R "), ps(1, [0x82, 0x9a], true), ps(2, [0xc2, 0xa9]), ps(3, "  ", true)];
  feed(decoder, [segments[1], segments[1], segments[2], segments[0], segments[3]]);
  assert.equal(decoder.snapshot(FREQ, T + 4)?.ps, null);
  feed(decoder, [segments[3], segments[1], segments[2]], T + 5);
  assert.equal(decoder.snapshot(FREQ, T + 7)?.ps, null);
  decoder.ingest(segments[0], T + 8);
  assert.equal(decoder.snapshot(FREQ, T + 8)?.ps, "R éñÉ€  ");
});

test("does not combine an observed PS change with old PS segments", () => {
  const decoder = station();
  const old = [ps(0, "AB"), ps(1, "CD"), ps(2, "EF"), ps(3, "GH")];
  const next = [ps(0, "12"), ps(1, "34"), ps(2, "56"), ps(3, "78")];
  feed(decoder, [...old, ...old, ...old.slice(0, 2)], T + 2);
  assert.equal(decoder.snapshot(FREQ, T + 20)?.ps, "ABCDEFGH");
  decoder.ingest(next[0], T + 21);
  assert.equal(decoder.snapshot(FREQ, T + 21)?.ps, null);
  feed(decoder, next.slice(1), T + 22);
  assert.equal(decoder.snapshot(FREQ, T + 24)?.ps, null);
  feed(decoder, next, T + 25);
  assert.equal(decoder.snapshot(FREQ, T + 28)?.ps, "12345678");
});

test("publishes a counted 0A Method A FM list, excluding fillers, AM, and the tuned frequency", () => {
  const decoder = station();
  feed(decoder, [af(1, 204), ps(0, "AB", true, [229, 1]), af(229, 204), af(124, 1), af(250, 12)], T + 2);
  assert.deepEqual(decoder.snapshot(FREQ, T + 6)?.alternativeFrequenciesHz, []);
  decoder.ingest(af(41, 205), T + 7);
  const result = decoder.snapshot(FREQ, T + 7)!;
  assert.deepEqual(result.alternativeFrequenciesHz, [87_600_000, 91_600_000, 107_900_000]);
  result.alternativeFrequenciesHz[0] = 0;
  assert.deepEqual(decoder.snapshot(FREQ, T + 7)?.alternativeFrequenciesHz, [87_600_000, 91_600_000, 107_900_000]);
  decoder.ingest(af(224, 205), T + 8);
  assert.deepEqual(decoder.snapshot(FREQ, T + 8)?.alternativeFrequenciesHz, []);
});

test("publishes only ascending Method B pairs anchored to the tuned frequency", () => {
  const decoder = station();
  feed(decoder, [af(229, 70), af(70, 124), af(70, 149), af(231, 124), af(28, 124), af(124, 154)], T + 2);
  assert.deepEqual(decoder.snapshot(FREQ, T + 7)?.alternativeFrequenciesHz, []);
  decoder.ingest(af(147, 124), T + 8);
  assert.deepEqual(decoder.snapshot(FREQ, T + 8)?.alternativeFrequenciesHz, [90_300_000, 102_900_000]);
  feed(decoder, [af(229, 70), af(70, 124), af(70, 149)], T + 9);
  assert.deepEqual(decoder.snapshot(FREQ, T + 11)?.alternativeFrequenciesHz, [90_300_000, 102_900_000]);
});

test("combines consecutive Method B sublists for the same anchor, replacing them on a new cycle", () => {
  const decoder = station();
  const first = [af(249, 124), ...Array.from({ length: 12 }, (_, i) => af(124, 130 + i))];
  feed(decoder, [...first, af(227, 124), af(60, 124)], T + 2);
  assert.deepEqual(decoder.snapshot(FREQ, T + 16)?.alternativeFrequenciesHz,
    [93_500_000, ...Array.from({ length: 12 }, (_, i) => 100_500_000 + i * 100_000)]);
  feed(decoder, [af(227, 70), af(70, 124), af(227, 124), af(124, 150)], T + 17);
  assert.deepEqual(decoder.snapshot(FREQ, T + 20)?.alternativeFrequenciesHz, [102_500_000]);
});

test("discards incomplete, invalid or ambiguous AF candidates without guessing FM codes", () => {
  const decoder = station();
  feed(decoder, [af(229, 124), af(124, 130), af(40, 50), af(227, 120), af(206, 126), af(3, 10)], T + 2);
  assert.deepEqual(decoder.snapshot(FREQ, T + 7)?.alternativeFrequenciesHz, []);
  feed(decoder, [af(228, 1), af(13, 30), af(229, 124)], T + 8);
  assert.deepEqual(decoder.snapshot(FREQ, T + 10)?.alternativeFrequenciesHz, []);
});

test("2A RadioText waits for contiguous segments through CR and never parses a dash as metadata", () => {
  const decoder = station();
  decoder.ingest(rt(2, [0x0d, 0x9a, 0xa9, 0x41]), T + 2);
  decoder.ingest(rt(0, [0x82, ...ascii(" - ")]), T + 3);
  assert.deepEqual(metadata(decoder), { radioText: null, title: null, artist: null });
  decoder.ingest(rt(1, "BAND"), T + 4);
  assert.deepEqual(metadata(decoder), { radioText: "é - BAND", title: null, artist: null });
});

test("2A and 2B support their full widths without a carriage return", () => {
  for (const versionB of [false, true]) {
    const decoder = station();
    const width = versionB ? 2 : 4;
    const segments = Array.from({ length: 16 }, (_, address) =>
      rt(address, String.fromCharCode(65 + address).repeat(width), { versionB }));
    feed(decoder, segments.slice(0, 15), T + 2);
    assert.equal(metadata(decoder).radioText, null);
    decoder.ingest(segments[15], T + 17);
    assert.equal(metadata(decoder).radioText, [..."ABCDEFGHIJKLMNOP"].map((letter) => letter.repeat(width)).join(""));
  }
});

test("clears old RadioText on A/B or group-width change", () => {
  const decoder = station();
  feed(decoder, [rt(0, "OLD\r"), rt(0, "NEW!", { ab: true })], T + 2);
  assert.equal(metadata(decoder).radioText, null);
  decoder.ingest(rt(1, "\r", { ab: true }), T + 4);
  assert.equal(metadata(decoder).radioText, "NEW!");
  decoder.ingest(rt(1, "\r", { ab: true, versionB: true }), T + 5);
  assert.equal(metadata(decoder).radioText, null);
  decoder.ingest(rt(0, "2B", { ab: true, versionB: true }), T + 6);
  assert.equal(metadata(decoder).radioText, "2B");
});

test("a conflicting segment on unchanged A/B does not reuse an old suffix", () => {
  const decoder = station();
  feed(decoder, [rt(0, "OLD:"), rt(1, "OLD\r")], T + 2);
  assert.equal(metadata(decoder).radioText, "OLD:OLD");
  decoder.ingest(rt(0, "NEW:"), T + 4);
  assert.equal(metadata(decoder).radioText, null);
  decoder.ingest(rt(1, "NEW\r"), T + 5);
  assert.equal(metadata(decoder).radioText, "NEW:NEW");
});

test("RadioText expires after six seconds without a complete repeat, despite live PI and partial RT", () => {
  const decoder = station();
  feed(decoder, [rt(0, "LIVE"), rt(1, " RT\r")], T + 2);
  assert.equal(metadata(decoder).radioText, "LIVE RT");
  decoder.ingest(rt(0, "LIVE"), T + 6_003);
  assert.equal(metadata(decoder, T + 6_003).radioText, "LIVE RT");
  assert.equal(metadata(decoder, T + 6_004).radioText, null);
  decoder.ingest(rt(1, " RT\r"), T + 6_005);
  assert.equal(metadata(decoder, T + 6_005).radioText, "LIVE RT");
});

test("RT+ needs a matching 3A ODA and applies marker offsets to untrimmed RDS characters", () => {
  const decoder = station();
  const tags = tag([1, 2, 4], [4, 8, 8], { type: 12 });
  feed(decoder, [rt(0, [0x20, 0x20, 0xc2, 0x74]), rt(1, "e - "), rt(2, [0x9a, 13]), tags], T + 2);
  assert.deepEqual(metadata(decoder), { radioText: "Éte - ñ", title: null, artist: null });
  feed(decoder, [oda(12, 0xffff), tags, oda(11), tags, oda(12, 0x4bd7, true), tags], T + 6);
  assert.deepEqual(metadata(decoder), { radioText: "Éte - ñ", title: null, artist: null });
  feed(decoder, [oda(12), tags], T + 12);
  assert.deepEqual(metadata(decoder), { radioText: "Éte - ñ", title: "Éte", artist: "ñ" });
  decoder.ingest(oda(12, 0xabcd), T + 14);
  assert.deepEqual(metadata(decoder), { radioText: "Éte - ñ", title: null, artist: null });
});

test("interleaved RT+ tags need complete current text and do not cross A/B changes or CR", () => {
  const decoder = station();
  feed(decoder, [oda(), rt(0, "TUNE"), tag([1, 0, 3], [4, 5, 7])], T + 2);
  assert.deepEqual(metadata(decoder), { radioText: null, title: null, artist: null });
  feed(decoder, [rt(1, " BY\r"), tag([0, 0, 0], [4, 5, 6])], T + 5);
  assert.deepEqual(metadata(decoder), { radioText: "TUNE BY", title: "TUNE", artist: "BY" });
  feed(decoder, [rt(0, "NEXT", { ab: true }), rt(1, " UP\r", { ab: true })], T + 7);
  assert.deepEqual(metadata(decoder), { radioText: "NEXT UP", title: null, artist: null });
});

test("RT+ rejects markers outside 2B text or overlapping unsupported characters", () => {
  const decoder = station();
  feed(decoder, [oda(8), rt(0, [65, 0xff], { versionB: true }), rt(1, "B\r", { versionB: true }),
    tag([4, 1, 2], [1, 32, 32], { type: 8 })], T + 2);
  assert.deepEqual(metadata(decoder), { radioText: "A B", title: null, artist: null });
});

test("an RT+ item toggle does not relabel old RadioText, and a stopped item is cleared", () => {
  const decoder = station();
  const tags = [[1, 0, 3], [4, 5, 7]] as const;
  feed(decoder, [oda(), rt(0, "TUNE"), rt(1, " ART"), rt(2, "\r"), tag(...tags)], T + 2);
  assert.deepEqual(metadata(decoder), { radioText: "TUNE ART", title: "TUNE", artist: "ART" });
  decoder.ingest(tag(...tags, { toggle: true }), T + 7);
  assert.deepEqual(metadata(decoder), { radioText: "TUNE ART", title: null, artist: null });
  feed(decoder, [rt(0, "NEXT", { ab: true }), rt(1, " XYZ", { ab: true }), rt(2, "\r", { ab: true }),
    tag(...tags, { toggle: true })], T + 8);
  assert.deepEqual(metadata(decoder), { radioText: "NEXT XYZ", title: "NEXT", artist: "XYZ" });
  decoder.ingest(tag(...tags, { toggle: true, running: false }), T + 12);
  assert.deepEqual(metadata(decoder), { radioText: "NEXT XYZ", title: null, artist: null });
});

test("an RT+ space tag clears all item fields and fresh RT alone does not extend their lifetime", () => {
  const decoder = station();
  const text = [rt(0, "TUNE"), rt(1, " ART"), rt(2, "\r")];
  const tags = tag([1, 0, 3], [4, 5, 7]);
  feed(decoder, [oda(), ...text, tags], T + 2);
  assert.deepEqual(metadata(decoder), { radioText: "TUNE ART", title: "TUNE", artist: "ART" });
  decoder.ingest(tag([2, 4, 4]), T + 7);
  assert.deepEqual(metadata(decoder), { radioText: "TUNE ART", title: null, artist: null });
  decoder.ingest(tags, T + 8);
  assert.equal(metadata(decoder).title, "TUNE");
  feed(decoder, text, T + 5_000);
  assert.equal(metadata(decoder, T + 6_008).title, "TUNE");
  assert.deepEqual(metadata(decoder, T + 6_009), { radioText: "TUNE ART", title: null, artist: null });
});

test("RT+ requires a fresh ODA assignment but repeats of the same assignment do not blank the item", () => {
  const decoder = station();
  const text = [rt(0, "TUNE"), rt(1, "\r")];
  const tags = tag([1, 0, 3]);
  feed(decoder, [oda(), ...text, tags], T + 2);
  feed(decoder, [...text, tags], T + 5_000);
  feed(decoder, [oda(), ...text, tags], T + 10_000);
  assert.equal(metadata(decoder, T + 10_003).title, "TUNE");
  feed(decoder, [...text, tags], T + 15_000);
  feed(decoder, [...text, tags], T + 20_000);
  assert.equal(metadata(decoder, T + 20_002).title, "TUNE");
  feed(decoder, [...text, tags], T + 22_001);
  assert.deepEqual(metadata(decoder, T + 22_003), { radioText: "TUNE", title: null, artist: null });
});

test("applies a pending RT+ clear as soon as the text is complete, without a snapshot", () => {
  const decoder = station();
  feed(decoder, [oda(), rt(0, "TUNE"), tag([1, 0, 3], [4, 5, 7]), tag([1, 4, 4]), rt(1, " ART"),
    rt(2, "\r"), tag([1, 0, 3])], T + 2);
  assert.deepEqual(metadata(decoder), { radioText: "TUNE ART", title: "TUNE", artist: null });
});

test("PI changes and explicit retune reset clear accumulated data and ODA", () => {
  const decoder = station();
  const establish = [ps(0, "AB"), ps(1, "CD"), ps(2, "EF"), ps(3, "GH")];
  feed(decoder, [...establish, ...establish, ps(0, "AB", false, [225, 1]), oda(), rt(0, "OLD\r"), tag([1, 0, 2])], T + 2);
  const initial = decoder.snapshot(FREQ, T + 20)!;
  assert.deepEqual([initial.ps, initial.radioText, initial.title, initial.alternativeFrequenciesHz],
    ["ABCDEFGH", "OLD", "OLD", [87_600_000]]);
  decoder.ingest(group(1, false, 0, 0, 0, OTHER_PI), T + 21);
  assert.equal(decoder.snapshot(FREQ, T + 21), null);
  decoder.ingest(group(1, false, 0, 0, 0, OTHER_PI), T + 22);
  const changed = decoder.snapshot(FREQ, T + 22)!;
  assert.deepEqual([changed.pi, changed.ps, changed.radioText, changed.title, changed.alternativeFrequenciesHz],
    ["A2FE", null, null, null, []]);
  feed(decoder, [oda(), rt(0, "OLD\r"), tag([1, 0, 2])], T + 23);
  assert.equal(metadata(decoder).title, "OLD");
  decoder.reset();
  assert.equal(decoder.snapshot(101_700_000, T + 26), null);
  feed(decoder, [rt(0, "NEW\r"), tag([1, 0, 2])], T + 27);
  const retuned = decoder.snapshot(101_700_000, T + 28)!;
  assert.deepEqual([retuned.freqHz, retuned.pi, retuned.radioText, retuned.title], [101_700_000, "E123", "NEW", null]);
});
