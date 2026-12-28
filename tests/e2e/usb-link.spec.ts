import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const root = path.join(process.cwd(), ".hermes", "e2e", "usb-sysfs-fixture");
const device = path.join(root, "1-2.3");

function connect(speed: number, devnum: number) {
  mkdirSync(device, { recursive: true });
  for (const [name, value] of Object.entries({ idVendor: "1d50", idProduct: "6089", speed, devnum, serial: "private-usb-fixture" })) {
    writeFileSync(path.join(device, name), String(value));
  }
}

test.beforeEach(async ({ page, baseURL }) => {
  connect(480, 1);
  await page.context().route("**/*", (route) => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
  await page.addInitScript(() => localStorage.setItem("hackrf-webui.location.v2", JSON.stringify({
    version: 2, configured: true, sourceMode: "catalog", gpsdFallbackMode: "catalog", catalogScope: {}, mapPin: null,
  })));
});

test.afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("the shared header and activity history follow the simulated USB device across recovery", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 720 });
  await page.goto("/settings");
  const indicator = () => page.getByRole("link", { name: /^USB link:/ });
  await expect(indicator()).toHaveAccessibleName(/High-speed.*480 Mb\/s/);
  await expect(indicator()).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Refresh hardware status" })).toBeInViewport({ ratio: 1 });
  await expect(indicator()).toHaveAttribute("title", /HackRF Simulator.*Firmware simulated/);
  rmSync(device, { recursive: true });
  await expect(indicator()).toHaveAccessibleName(/Disconnected/, { timeout: 12_000 });
  connect(12, 2);
  await expect(indicator()).toHaveAccessibleName(/Degraded.*12 Mb\/s/, { timeout: 12_000 });
  await page.goto("/fm");
  await expect(indicator()).toHaveAccessibleName(/Degraded/);
  connect(480, 3);
  await expect(indicator()).toHaveAccessibleName(/High-speed/, { timeout: 12_000 });
  for (const endpoint of ["/api/hardware", "/api/runtime/diagnostics"]) {
    const response = await request.get(endpoint);
    expect(response.ok()).toBe(true);
    const body = await response.text();
    expect(body.includes("private-usb-fixture") || body.includes(root)).toBe(false);
  }
  await page.getByRole("button", { name: "While you were away" }).click();
  const linkHistory = page.getByRole("list", { name: "USB link transitions" });
  await expect(linkHistory.getByRole("listitem").first()).toHaveText(/High-speed.*480 Mb\/s/);
  await expect(linkHistory.getByRole("listitem").nth(1)).toHaveText(/Degraded.*12 Mb\/s/);
  await expect(linkHistory.getByRole("listitem").nth(2)).toHaveText(/Disconnected/);
  await page.keyboard.press("Escape");
  await indicator().click();
  await expect(page.getByRole("heading", { name: "USB link" })).toBeVisible();
  await expect(page.getByText("480 Mb/s", { exact: true })).toBeVisible();
  await expect(page.locator("#usb-link")).toContainText("Hardware revision");
  await expect(page.locator("#usb-link")).toContainText("virtual");
  await expect(indicator()).toHaveAccessibleName(/High-speed/);
});

test("runtime only starts a test on click, cancels and cleans up, and reports no physical measurement in simulator", async ({ page, request }) => {
  const endpoint = "/api/hardware/usb-test";
  const fm = { kind: "fm", module: "fm", controls: { lna: 0, vga: 0, audioGain: 1 }, station: { id: "usb-e2e", name: "USB E2E", freqMhz: 100 } };
  let starts = 0;
  page.on("request", (req) => { if (new URL(req.url()).pathname === endpoint && req.method() === "POST") starts++; });
  await page.goto("/runtime");
  const run = page.getByRole("button", { name: "Run RX throughput test" });
  await expect(run).toBeEnabled();
  expect(starts).toBe(0);
  const sessionResponse = await request.post("/api/radio/sessions", { data: fm });
  expect(sessionResponse.status()).toBe(201);
  const session = await sessionResponse.json();
  try {
    const hardware = await (await request.get("/api/hardware")).json();
    expect(hardware.activeStream?.freqHz).toBe(100_000_000);
    expect(hardware.usbLink).toMatchObject({ source: "simulator", testAvailability: "busy", sampleRateHz: null, nominalBytesPerSecond: null });
    await page.getByRole("button", { name: "Refresh diagnostics" }).click();
    await expect(run).toBeDisabled();
    const refused = await request.post(endpoint, { data: { id: "ddbf748f-19ac-467a-9df9-775279517ce1" } });
    expect(refused.status()).toBe(409);
    expect((await (await request.get("/api/radio/sessions")).json()).sessions[0].id).toBe(session.id);
  } finally { await request.delete(`/api/radio/sessions/${session.id}`); }
  await page.getByRole("button", { name: "Refresh diagnostics" }).click();
  await expect(run).toBeEnabled();
  await run.click();
  const state = async () => (await (await request.get("/api/hardware")).json()).usbLink?.testAvailability;
  await expect.poll(state).toBe("running");
  const busy = await request.post(endpoint, { data: { id: "ddbf748f-19ac-467a-9df9-775279517ce1" } });
  expect(busy.status()).toBe(409);
  expect((await request.post("/api/radio/sessions", { data: fm })).status()).toBe(409);
  await page.getByRole("button", { name: "Cancel RX throughput test" }).click();
  await expect(page.getByText("RX throughput test cancelled.")).toBeVisible();
  await expect.poll(state).toBe("available");
  await run.click();
  await expect(page.getByText("Simulation complete. No physical throughput was measured.")).toBeVisible();
  expect(starts).toBe(2);
  await expect.poll(state).toBe("available");
});
