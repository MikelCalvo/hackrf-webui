import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const installer = readFileSync(new URL("../scripts/install-dump1090-fa.mjs", import.meta.url), "utf8");

test("dump1090-fa readiness requires an executable from the requested revision", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dump1090-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scripts = join(root, "scripts");
  const cache = join(root, ".cache", "adsb-runtime", "dump1090-fa");
  const bin = join(root, "bin");
  const program = join(scripts, "install-dump1090-fa.mjs");
  const decoder = join(bin, "dump1090-fa");
  const manifest = join(cache, "manifest.json");
  const previous = "4f47d12a18db24238ab2d91c8637dae25937fd98";
  const current = "0339a57b89cd6e61856cbb13ae342c31ae7be5ac";
  const check = (ref?: string) => spawnSync(process.execPath, [program, "--check-installed"], {
    env: { ...process.env, DUMP1090_FA_REF: ref ?? "", DUMP1090_FA_REINSTALL: "0" },
    // Fail immediately if check mode accidentally takes the installer path.
    timeout: 2_000,
    encoding: "utf8",
  });

  mkdirSync(scripts);
  mkdirSync(cache, { recursive: true });
  mkdirSync(bin);
  writeFileSync(program, installer);
  writeFileSync(decoder, "not executed", { mode: 0o755 });
  writeFileSync(manifest, JSON.stringify({ ref: previous, outputPath: decoder }));
  const stale = check();
  assert.ifError(stale.error);
  assert.equal(stale.status, 1, stale.stderr);
  assert.equal(check(previous).status, 0);
  assert.equal(readFileSync(decoder, "utf8"), "not executed");
  assert.ok(!existsSync(join(cache, `dump1090-fa-${current}.tar.gz`)));

  writeFileSync(manifest, JSON.stringify({ ref: current, outputPath: decoder }));
  assert.equal(check().status, 0);
  rmSync(decoder);
  writeFileSync(decoder, "not executable", { mode: 0o644 });
  assert.equal(check().status, 1);
  rmSync(decoder);
  assert.equal(check().status, 1);
});

test("dump1090-fa installer tolerates GCC format truncation diagnostics from pinned upstream", () => {
  assert.match(installer, /-Wno-error=format-truncation/);
});
