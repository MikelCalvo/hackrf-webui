import { test } from "node:test";
import assert from "node:assert/strict";
import { createEmptyStoredAppLocation, resolveAppLocation } from "@/lib/location";
import { buildPaletteTuneRequest } from "@/lib/command-palette";
import { validateCreateRadioSessionRequest as create, validateUpdateRadioSessionRequest as patch } from "@/server/radio/validation";

const site = { key: "city:es-bilbao", label: "Bilbao, ES" };
const controls = { lna: 24, vga: 20, audioGain: 1 };
const station = { name: "My station", freqMhz: 99.9, id: "local" };
const tune = { module: "fm", kind: "fm", station, controls, site };
const fm = { module: "fm" } as const;

test("FM band scans are explicit standalone commands, never accepted on another module", () => {
  for (const scan of ["start", "cancel"]) {
    assert.deepEqual(patch({ scan }, fm), { ok: true, value: { scan } });
    for (const extra of [{ station }, { controls }, { seek: 1 }, { site }, { results: [] }]) {
      assert.equal(patch({ scan, ...extra }, fm).ok, false);
    }
    assert.equal(patch({ scan }, { module: "pmr" }).ok, false);
    assert.equal(patch({ scan }).ok, false);
    assert.equal(create({ ...tune, scan }).ok, false);
  }
  for (const scan of [null, "run", true, 0, {}]) assert.equal(patch({ scan }, fm).ok, false);
});

test("FM tunes carry a coarse site, not arbitrary fields or receiver evidence", () => {
  assert.deepEqual(create(tune), { ok: true, value: tune });
  assert.deepEqual(patch({ site, station }, fm), { ok: true, value: { site, station } });
  for (const value of [null, { ...site, key: "../" }, { ...site, label: "" }, { ...site, label: "a\nb" },
    { ...site, label: "x".repeat(97) }, { ...site, key: "z".repeat(129) }, { ...site, pi: "E205" }]) {
    assert.equal(create({ ...tune, site: value }).ok, false);
    assert.equal(patch({ site: value, station }, fm).ok, false);
  }
  for (const precise of [
    { key: "grid:41.234567,-3.456789", label: "Area" },
    { key: "city:es-bilbao", label: "41.234567, -3.456789" },
    { key: "city:41.234567,-3.456789", label: "Area" },
  ]) assert.equal(create({ ...tune, site: precise }).ok, false);
  assert.equal(patch({ site }, fm).ok, false);
  assert.equal(patch({ site, controls }, { module: "pmr" }).ok, false);
});

test("palette and dial use the configured receiver site, never a station's coordinates", async () => {
  const stored = createEmptyStoredAppLocation();
  stored.configured = true;
  Object.assign(stored.catalogScope, { cityId: "es-bilbao", cityName: "Bilbao", countryCode: "ES" });
  const loc = resolveAppLocation(stored, null);
  assert.deepEqual(buildPaletteTuneRequest({ kind: "fm", station }, controls, loc), tune);
  const { fmSite } = await import("@/lib/fm-site");
  assert.deepEqual(fmSite(loc), site);
  assert.deepEqual(fmSite(null), { key: "local", label: "Local" });
  const pos = { latitude: 41.234567, longitude: -3.456789 };
  const grid = fmSite({ ...loc, sourceMode: "map", resolvedPosition: pos, sourceStatus: "ready" });
  assert.notEqual(grid.key, site.key);
  assert.doesNotMatch(JSON.stringify(grid), /23456|456789/);
  assert.notEqual(fmSite({ ...loc, sourceMode: "gpsd", sourceStatus: "ready",
    resolvedPosition: { ...pos, longitude: -4 } }).key, grid.key);
});
