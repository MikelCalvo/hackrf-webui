import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
