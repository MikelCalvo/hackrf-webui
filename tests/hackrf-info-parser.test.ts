import assert from "node:assert/strict";
import test from "node:test";

import { hackrfProductLabel, parseHackrfInfoOutput } from "@/server/hackrf-info";

test("hackrfProductLabel strips the numeric board ID prefix for display", () => {
  assert.equal(hackrfProductLabel("2 (HackRF One)"), "HackRF One");
  assert.equal(hackrfProductLabel("4 (HackRF One)"), "HackRF One");
  assert.equal(hackrfProductLabel("5 (HackRF Pro)"), "HackRF Pro");
  assert.equal(hackrfProductLabel("HackRF One"), "HackRF One");
});

test("hackrfProductLabel does not invent a model without a board name", () => {
  for (const board of [undefined, null, "", "  ", "2", "2 ( )", "2 ()"]) {
    assert.equal(hackrfProductLabel(board), "", `board: ${JSON.stringify(board)}`);
  }
});

test("parseHackrfInfoOutput preserves firmware values containing colons", () => {
  const parsed = parseHackrfInfoOutput(`
Board ID Number: 2 (HackRF One)
Firmware Version: v2.1.0 (API:1.08)
Part ID Number: 0xa000cb3c 0x00584769
Hardware Revision: r10
Serial number: 0000000000000000436c63dc2f5c6f63
`);

  assert.equal(parsed.board, "2 (HackRF One)");
  assert.equal(parsed.firmware, "v2.1.0 (API:1.08)");
  assert.equal(parsed.hardware, "r10");
  assert.equal(parsed.serial, "0000000000000000436c63dc2f5c6f63");
});
