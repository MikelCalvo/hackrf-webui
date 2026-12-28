import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

test("FM multiplex decodes checked RDS groups only on a listening frequency, without changing PCM", (t) => {
  const flags = spawnSync("pkg-config", ["--cflags", "--libs", "libhackrf"], { encoding: "utf8" });
  if (flags.status !== 0 || spawnSync("cc", ["--version"]).status !== 0) {
    return t.skip("Native test needs a C compiler and libhackrf headers, not a radio");
  }
  const dir = mkdtempSync(path.join(tmpdir(), "wfm-rds-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, "receiver");
  execFileSync("cc", ["-std=c11", "-O2", "tests/native-rds.c", "-o", exe, ...flags.stdout.trim().split(/\s+/), "-lm"]);
  const run = spawnSync(exe, [], { timeout: 20000 });
  const stderr = run.stderr.toString();
  assert.equal(run.status, 0, stderr);
  const [, origin, seek, listen, invalid, direct] = stderr.trimEnd().split(/@\w+\n?/).map((s) => s.trim());
  assert.equal(seek, "");
  assert.equal(invalid, "");
  const expected = ["E123,04A0,E102,4142", "E123,0CA1,E123,4344", "E123,24A0,534F,4E47", "E123,2CA0,E123,4142"];
  const lines = origin.split("\n");
  assert.ok(lines.length >= 8 && lines.length <= 9, `expected single delivery per complete group: ${stderr}`);
  for (const [i, line] of lines.entries()) {
    assert.equal(line, `RDS freq=99900000 blocks=${expected[(i + 1) % 4]}`);
  }
  assert.deepEqual(listen.split("\n"), Array(4).fill("RDS freq=100500000 blocks=EF09,04A0,E100,5258"));
  assert.deepEqual(direct.split("\n"), Array(3).fill("RDS freq=88000000 blocks=EF09,04A0,E100,5258"));
  const audioOnly = spawnSync(exe, ["audio-only"], { timeout: 20000 });
  assert.equal(audioOnly.status, 0, audioOnly.stderr.toString());
  assert.doesNotMatch(audioOnly.stderr.toString(), /RDS freq=/);
  assert.ok(run.stdout.length > 330000 && run.stdout.length < 340000, "only the listening windows produce audio");
  assert.ok(run.stdout.equals(audioOnly.stdout), "the metadata branch must be bit-transparent to audio");
});
