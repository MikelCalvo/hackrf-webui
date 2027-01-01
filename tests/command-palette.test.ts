import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPaletteTuneRequest,
  capturePaletteHref,
  getPaletteChannelEntries,
  matchPaletteEntries,
  parsePaletteFmFrequency,
  type PaletteEntry,
} from "../src/lib/command-palette";
import { validateCreateRadioSessionRequest } from "../src/server/radio/validation";

const controls = { lna: 16, vga: 12, audioGain: 2 };

test("numeric FM commands use the existing complete-input parser and FM limits", () => {
  for (const [query, expected] of [["99,9", 99.9], [" 99.9 MHz ", 99.9], ["64", 64], ["108", 108]] as const) {
    assert.equal(parsePaletteFmFrequency(query), expected);
  }
  for (const query of ["", "99.9oops", "99,9,1", "1e2", "108.001", "63.999", "Infinity", "-99.9", "99.9999999"]) {
    assert.equal(parsePaletteFmFrequency(query), null, query);
  }
});

test("matching folds accents, ranks exact names over prefixes, and bounds results", () => {
  const entry = (id: string, label: string, keywords: string): PaletteEntry => ({ id, label, detail: "Test", keywords, action: { kind: "navigate", href: "/fm" } });
  const entries = [entry("first", "Radio Nacional Extra", "Madrid"), entry("second", "Rádio Nacional", "Madrid"), entry("third", "Other", "Radio Nacional")];
  assert.deepEqual(matchPaletteEntries(entries, "radio nacional", 2).map(({ id }) => id), ["second", "first"]);
  assert.deepEqual(matchPaletteEntries(entries, "madrid rádio").map(({ id }) => id), ["first", "second"]);
  assert.deepEqual(matchPaletteEntries(entries, "nonsense"), []);
});

test("PMR, airband and maritime results use stable catalog IDs and valid manual actions", () => {
  const entries = getPaletteChannelEntries();
  for (const [query, module, id, freq] of [
    ["pmr ch1", "pmr", "pmr446-1", 446.00625],
    ["121,500", "airband", "airband-guard-121500", 121.5],
    ["maritime distress", "maritime", "maritime-common-16", 156.8],
  ] as const) {
    const [entry] = matchPaletteEntries(entries, query);
    assert.equal(entry.action.kind, "channel");
    if (entry.action.kind !== "channel") continue;
    assert.equal(entry.action.module, module);
    const request = buildPaletteTuneRequest(entry.action, controls, null);
    assert.equal(request.kind, "narrowband");
    if (request.kind !== "narrowband") continue;
    assert.equal(request.mode, "manual");
    assert.equal(request.manualChannelId, id);
    assert.equal(request.channels[0].freqMhz, freq);
    assert.deepEqual(request.controls, controls);
    assert.equal(validateCreateRadioSessionRequest(request).ok, true);
  }
});

test("capture links carry only the encoded selected identifier", () => {
  assert.equal(capturePaletteHref("capture one&x=#1"), "/sigint?capture=capture+one%26x%3D%231");
});

test("System Status remains searchable by its legacy name and storage", async () => {
  const { PALETTE_NAVIGATION } = await import("../src/lib/command-palette");
  for (const q of ["system status", "runtime diagnostics", "storage"]) {
    const [target] = matchPaletteEntries(PALETTE_NAVIGATION, q);
    assert.equal(target?.label, "Open System Status");
    assert.deepEqual(target?.action, { kind: "navigate", href: "/runtime" });
  }
});
