import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import Module, { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test, type TestContext } from "node:test";

function fixture(t: TestContext) {
  const scratch = process.env.TMPDIR ?? path.join(process.cwd(), ".hermes");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "usb-link-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const add = (name: string, speed = "480", devnum = "4", product = "6089") => {
    const dir = path.join(root, name);
    mkdirSync(dir, { recursive: true });
    for (const [file, value] of Object.entries({ idVendor: "1d50", idProduct: product, speed, devnum, serial: "private-fixture-id" })) {
      writeFileSync(path.join(dir, file), `${value}\n`);
    }
    return dir;
  };
  return { root, add };
}

const usb = () => import("@/server/usb-link");

test("USB speed is not an implicit reception test", async () => {
  const { classifyUsbLink } = await usb();
  assert.equal(classifyUsbLink(12), "degraded");
  assert.equal(classifyUsbLink(480), "high-speed");
  assert.equal(classifyUsbLink(null), "unknown");
  assert.equal(classifyUsbLink(5000), "unknown");
});

test("reads only the HackRF One's negotiated speed, not the parent rate or the serial", async (t) => {
  const { readUsbLink } = await usb();
  const { root, add } = fixture(t);
  add("1-2", "480", "2", "ffff");
  add("1-2.1", "12");
  mkdirSync(path.join(root, "1-2.1:1.0"));
  const observation = readUsbLink(root);
  assert.deepEqual(observation.link, { state: "degraded", speedMbps: 12 });
  assert.equal(JSON.stringify(observation).includes("private-fixture-id"), false);
});

test("absent sysfs, attribute permission errors and multiple units remain unknown", async (t) => {
  const { readUsbLink } = await usb();
  const { root, add } = fixture(t);
  assert.equal(readUsbLink(path.join(root, "missing")).link.state, "unknown");
  assert.equal(readUsbLink(root).link.state, "disconnected");
  const device = add("1-1");
  assert.equal(readUsbLink(root, {
    list: readdirSync,
    read(file) {
      if (file === path.join(device, "speed")) throw Object.assign(new Error(), { code: "EACCES" });
      return readFileSync(file, "utf8");
    },
  }).link.state, "unknown");
  add("1-2", "12", "5");
  assert.equal(readUsbLink(root).link.state, "unknown");
});

test("a disappearing device or same-port reenumeration during the read cannot publish a speed", async (t) => {
  const { readUsbLink } = await usb();
  const { root, add } = fixture(t);
  const device = add("1-1");
  for (const replace of [false, true]) {
    add("1-1");
    const before = readUsbLink(root);
    const raced = readUsbLink(root, {
      list: readdirSync,
      read(file) {
        const value = readFileSync(file, "utf8");
        if (file === path.join(device, "speed")) {
          rmSync(device, { recursive: true });
          if (replace) add("1-1", "12", "9");
        }
        return value;
      },
    });
    assert.equal(raced.link.state, "unknown");
    const after = readUsbLink(root);
    assert.equal(after.link.state, replace ? "degraded" : "disconnected");
    assert.notEqual(after.identity, before.identity);
  }
});

// Redirect only the Linux USB filesystem boundary. The native status code,
// enumeration, metadata cache, and CLI parser still run end to end.
async function nativeStatusFixture(t: TestContext) {
  const { root, add } = fixture(t);
  const sysfs = "/sys/bus/usb/devices";
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  for (const [command, script] of Object.entries({
    ffmpeg: "exit 0",
    hackrf_info: "printf '%s\\n' 'Board ID Number: 2 (HackRF One)' 'Firmware Version: test-fw'",
  })) {
    writeFileSync(path.join(bin, command), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  }
  for (const [name, value] of Object.entries({
    PATH: bin,
    HACKRF_WEBUI_NATIVE_BIN: path.join(bin, "hackrf_info"),
    HACKRF_WEBUI_SIMULATOR: "0",
  })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  let inaccessible = false;
  for (const name of ["readdirSync", "readFileSync"] as const) {
    t.mock.method(fs, name, new Proxy(fs[name], {
      apply(original, thisArg, [file, ...args]) {
        if (typeof file === "string" && (file === sysfs || file.startsWith(`${sysfs}/`))) {
          if (inaccessible) throw Object.assign(new Error("fixture permission denied"), { code: "EACCES" });
          file = root + file.slice(sysfs.length);
        }
        return Reflect.apply(original, thisArg, [file, ...args]);
      },
    }));
  }
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const loader = Module as typeof Module & { _load: (id: string, parent: unknown, isMain: boolean) => unknown };
  const load = loader._load;
  t.mock.method(loader, "_load", (id: string, parent: unknown, isMain: boolean) =>
    id === "server-only" ? {} : load.call(loader, id, parent, isMain));
  const { hackrfService } = await import("@/server/hackrf");
  return { add, status: (probe = true) => hackrfService.getStatus(probe), denyAccess: () => { inaccessible = true; } };
}

test("native status removes model and cached firmware when sysfs becomes ambiguous", async (t) => {
  const { add, status } = await nativeStatusFixture(t);
  add("1-1");
  assert.equal(status().firmware, "test-fw");
  assert.equal(status().product, "HackRF One");
  add("1-2", "480", "5", "604b");
  const unknown = status();
  assert.equal(unknown.usbLink?.state, "unknown");
  assert.equal(unknown.product, "");
  assert.equal(unknown.firmware, "");
});

test("native status keeps the identified model without speed or CLI metadata, but not without sysfs access", async (t) => {
  const { add, status, denyAccess } = await nativeStatusFixture(t);
  add("1-1", "", "6");
  const identified = status(false);
  assert.equal(identified.usbLink?.state, "unknown");
  assert.equal(identified.firmware, "");
  assert.equal(identified.product, "HackRF One");
  denyAccess();
  const unknown = status();
  assert.equal(unknown.usbLink?.state, "unknown");
  assert.equal(unknown.product, "");
});
