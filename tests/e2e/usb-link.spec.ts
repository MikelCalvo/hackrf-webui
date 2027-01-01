import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const root = path.join(process.cwd(), ".hermes", "e2e", "usb-sysfs-fixture");
const device = path.join(root, "1-2.3");

test("the USB header opens by touch and keyboard at 320 px and links to Runtime", async ({ page }) => {
  await page.goto("/pmr");
  const indicator = page.getByRole("button", { name: /^USB link:/ });
  const dialog = page.getByRole("dialog", { name: "USB link" });
  await expect(indicator).toHaveAccessibleName(/High-speed.*480 Mb\/s/);
  await expect(indicator).toHaveText("480");
  for (const control of [indicator, page.getByRole("button", { name: "Open station library" }),
    page.getByRole("button", { name: "Open command palette" }), page.getByTitle("Edit global operating location"),
    page.getByRole("button", { name: "Refresh hardware status" }), page.getByRole("button", { name: "While you were away" })]) {
    await expect(control).toBeInViewport({ ratio: 1 });
  }
  await indicator.tap();
  await expect(page).toHaveURL(/\/pmr$/);
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByText("HackRF Simulator", { exact: true })).toBeVisible();
  await expect(dialog.getByText("simulated", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Close USB link details" }).tap();
  await expect(dialog).toBeHidden();
  await indicator.focus();
  await page.keyboard.press("Space");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Close USB link details" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(indicator).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  const runtime = dialog.getByRole("link", { name: /System Status/ });
  await expect(runtime).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/runtime#usb-link$/);
  await expect(dialog).toBeHidden();
  await expect(page.locator("#usb-link").getByRole("heading", { name: "USB link" })).toBeInViewport();
});

test.use({ viewport: { width: 320, height: 720 }, hasTouch: true });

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
  const indicator = () => page.getByRole("button", { name: /^USB link:/ });
  const dialog = page.getByRole("dialog", { name: "USB link" });
  await expect(indicator()).toHaveAccessibleName(/High-speed.*480 Mb\/s/);
  await expect(indicator()).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Refresh hardware status" })).toBeInViewport({ ratio: 1 });
  await indicator().tap();
  await expect(dialog.getByRole("status")).toHaveText(/High-speed.*480 Mb\/s/);
  rmSync(device, { recursive: true });
  await expect(dialog.getByRole("status")).toHaveText(/Disconnected/, { timeout: 12_000 });
  await expect(dialog).toContainText("Not detected");
  connect(12, 2);
  await expect(dialog.getByRole("status")).toHaveText(/Degraded.*12 Mb\/s/, { timeout: 12_000 });
  await expect(indicator()).toHaveText("12");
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
  await indicator().tap();
  await dialog.getByRole("link", { name: /System Status/ }).tap();
  const runtime = page.locator("#usb-link");
  await expect(runtime.getByRole("heading", { name: "USB link" })).toBeVisible();
  await expect(runtime.getByText("480 Mb/s", { exact: true })).toBeVisible();
  await expect(runtime).toContainText("Hardware revision");
  await expect(runtime).toContainText("virtual");
  await expect(indicator()).toHaveAccessibleName(/High-speed/);
});

test("open USB details update configured RX values on the existing hardware poll", async ({ page }) => {
  // The simulator never claims a physical IQ rate; exercise the UI with the
  // same response fields the real receiver publishes when RX is configured.
  let requests = 0;
  let sampleRateHz: number | null = null;
  let identified = true;
  await page.route("**/api/hardware", async (route) => {
    requests++;
    const upstream = await route.fetch();
    const json = await upstream.json();
    await route.fulfill({ response: upstream, json: {
      ...json, ...(identified ? {} : { product: "", firmware: "", hardware: "" }), usbLink: {
        ...json.usbLink, ...(identified ? {} : { state: "unknown", speedMbps: null }),
        sampleRateHz, nominalBytesPerSecond: sampleRateHz == null ? null : sampleRateHz * 2,
      },
    } });
  });
  await page.clock.install();
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto("/settings");
  const indicator = page.getByRole("button", { name: /^USB link:/ });
  const dialog = page.getByRole("dialog", { name: "USB link" });
  await expect(indicator).toHaveAccessibleName(/High-speed/);
  const before = requests;
  await indicator.tap();
  await expect(dialog.getByText("Configured RX sample rate", { exact: true }).locator("..").getByText("Unavailable")).toBeVisible();
  await expect(dialog.getByText("Nominal RX IQ payload", { exact: true }).locator("..").getByText("Unavailable")).toBeVisible();
  expect(requests).toBe(before);
  sampleRateHz = 2_400_000;
  await page.clock.runFor(5_000);
  await expect(dialog.getByText("2.4 MS/s", { exact: true })).toBeVisible();
  await expect(dialog.getByText("4.8 MB/s", { exact: true })).toBeVisible();
  expect(requests - before).toBe(1);
  identified = false;
  sampleRateHz = null;
  await page.clock.runFor(5_000);
  await expect(dialog.getByRole("status")).toHaveText(/Unknown/);
  await expect(dialog.getByText("Device", { exact: true }).locator("..").getByText("Unavailable")).toBeVisible();
  await expect(dialog.getByText("Firmware", { exact: true }).locator("..").getByText("Unavailable")).toBeVisible();
  await dialog.getByRole("link", { name: /System Status/ }).tap();
  const runtime = page.locator("#usb-link");
  await expect(runtime.getByText("Device", { exact: true }).locator("..").getByText("Unavailable")).toBeVisible();
});

test("the desktop hardware badge does not name an unverified USB device", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  const header = page.getByRole("banner");
  let responseReceived = false;
  await page.route("**/api/hardware", async (route) => {
    const upstream = await route.fetch();
    const json = await upstream.json();
    await route.fulfill({ response: upstream, json: {
      ...json, product: "", firmware: "", hardware: "", state: "error",
      usbLink: { ...json.usbLink, source: "usb", state: "unknown", speedMbps: null },
    } });
    responseReceived = true;
  });
  await page.goto("/settings");
  await expect.poll(() => responseReceived).toBe(true);
  await expect(header.getByLabel(/^USB link:.*Unknown/)).toBeVisible();
  await expect(header).not.toContainText("HackRF One");
});

test("Runtime explains why a physical 12 Mb/s link cannot run the RX test", async ({ page }) => {
  // Project a physical refusal onto the real simulator's status response; no USB is opened.
  await page.route("**/api/hardware", async (route) => {
    const upstream = await route.fetch();
    const status = await upstream.json();
    await route.fulfill({ response: upstream, json: {
      ...status, product: "HackRF One", firmware: "", hardware: "", serial: "",
      usbLink: { ...status.usbLink, source: "usb", state: "degraded", speedMbps: 12,
        testAvailability: "unavailable", testUnavailableReason: "insufficient-bandwidth" },
    } });
  });
  await page.goto("/runtime");
  const runtime = page.locator("#usb-link");
  await expect(runtime.getByText("12 Mb/s", { exact: true })).toBeVisible();
  await expect(runtime.getByRole("button", { name: "Run RX throughput test" })).toBeDisabled();
  await expect(runtime.getByText(/insufficient USB bandwidth/i)).toBeVisible();
});

test("runtime only starts a test on click, cancels and cleans up, and reports no physical measurement in simulator", async ({ page, request }) => {
  connect(12, 1);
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
