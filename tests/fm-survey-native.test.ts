import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

test("SURVEY collects only new multiplex groups while keeping all probe PCM out of the encoder", (t) => {
  const flags = spawnSync("pkg-config", ["--cflags", "libhackrf"], { encoding: "utf8" });
  if (flags.status !== 0 || spawnSync("cc", ["--version"]).status !== 0) return t.skip("Requires native build tools");
  const dir = mkdtempSync(path.join(tmpdir(), "fm-survey-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, "receiver");
  execFileSync("cc", ["-std=c11", "-O2", "-DRDS_SURVEY_TEST", "tests/wfm-offline.c", "-o", exe,
    ...flags.stdout.trim().split(/\s+/).filter(Boolean), "-lm"]);
  function probe(cmd: string) {
    const run = spawnSync(exe, ["-m", "wfm", "-f", "99900000", "-R", "300", "-l", "24", "-g", "20"],
      { input: `${cmd} 88000000\n`, timeout: 10000 });
    const stderr = run.stderr.toString();
    assert.equal(run.status, 0, stderr);
    assert.match(stderr, /RDS freq=99900000 blocks=E123/);
    assert.match(stderr, /RETUNED target=88\.000000/);
    return { pcm: run.stdout, groups: stderr.split("RETUNED")[1].split("\n").filter((line) => line.startsWith("RDS ")) };
  }
  const seek = probe("SEEK");
  assert.deepEqual(seek.groups, []);
  assert.ok(seek.pcm.length > 42000 && seek.pcm.length < 44000);
  const check = probe("SURVEY");
  assert.ok(check.groups.length >= 4);
  for (const line of check.groups) assert.equal(line, "RDS freq=88000000 blocks=EF09,04A0,E100,5258");
  assert.ok(check.pcm.equals(seek.pcm));
});
