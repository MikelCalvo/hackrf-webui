import assert from "node:assert/strict";
import test from "node:test";
import { buildCustomStation } from "@/lib/catalog";

const preset = (freqMhz: string) => buildCustomStation({ freqMhz, name: "Station", description: "", city: "", country: "" });

test("manual FM presets use the same decimal frequency for storage and tuning", () => {
  for (const v of ["88.9", "88,900", " 88,9 "]) assert.equal(preset(v).freqMhz, 88.9);
  assert.equal(preset("100").freqMhz, 100);
});

test("malformed frequency strings never create a partially parsed preset", () => {
  for (const v of ["", "88,9.1", "88.9.9", "88,", "88e0", "NaN", "88xyz"]) {
    assert.throws(() => preset(v), /frequency/i, `Unexpected preset for ${v}`);
  }
});
