import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { SystemStatus } from "../../src/lib/system-status";

const evidence = process.env.STATUS_EVIDENCE_DIR;
const epoch = Date.parse("2027-01-01T10:15:00Z");
const endpoint = "**/api/runtime/status";

function sample(sampledAt = epoch): SystemStatus {
  const usbAlert = { atMs: epoch - 56_000, module: "usb", severity: "warning", title: "USB link below High-speed", advice: "Connect the receiver directly to a High-speed USB port." } as const;
  return {
    sampledAt, version: "1.4.0", node: "v24.22.2", platform: "linux", arch: "x64", release: "6.12.8-arch1-1", cpus: 8,
    host: { cpuPercent: 23, totalBytes: 16 * 1024 ** 3, availableBytes: 9 * 1024 ** 3, temperatureC: 52.3, uptimeSeconds: 45618, mainsOnline: true, battery: { percent: 73, state: "charging" } },
    simulator: false, replay: false, clients: 2, ais: "stopped", adsb: "running",
    hardware: { state: "connected", product: "HackRF One", hardware: "r9", firmware: "2024.02.1", usbLink: {
      state: "degraded", source: "usb", speedMbps: 12, sampleRateHz: 2_400_000, nominalBytesPerSecond: 4_800_000, testAvailability: "unavailable", testUnavailableReason: "insufficient-bandwidth",
    } },
    sessions: [{ module: "fm", state: "active", startedAt: "2027-01-01T10:11:35Z", freqHz: 99_100_000, lna: 0, vga: 16,
      audioGain: 0.8, snrDb: 23.8, levelDbfs: -27.1, clipRate: 0, rds: "decoded", scanning: false, recording: true }],
    historyAvailable: true, alerts: [usbAlert], events: [
      { atMs: epoch - 8_000, module: "fm", severity: "info", title: "FM receiver active", advice: null }, usbAlert,
      { atMs: epoch - 137_000, module: "adsb", severity: "error", title: "ADS-B decoder interrupted", advice: "Check the decoder status before restarting reception." },
      { atMs: epoch - 180_000, module: "receiver", severity: "info", title: "Receiver connected", advice: null },
    ],
  };
}

async function coherentUsbFixture(page: Page) {
  await page.route("**/api/hardware", (route) => route.fulfill({ json: sample().hardware }));
}

async function screenshot(page: Page, name: string) {
  if (evidence) await page.screenshot({ path: join(evidence, name), fullPage: true, animations: "disabled" });
}

const host = (page: Page) => page.getByRole("region", { name: "Host telemetry" });
const receiver = (page: Page) => page.getByRole("region", { name: "Receiver" });
const timeline = (page: Page) => page.getByRole("region", { name: "Event timeline" });
const diagnostics = (page: Page) => page.getByRole("region", { name: "Runtime diagnostics" });
const refresh = (page: Page) => page.getByRole("button", { name: "Refresh status" });

test.beforeEach(async ({ context, baseURL }) => {
  await context.route("**/*", (route) => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
});

test("System Status renders live metrics, USB context, diagnosis and a filterable timeline", async ({ page }) => {
  const methods: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1080 });
  await coherentUsbFixture(page);
  await page.clock.install({ time: epoch });
  let tick = 0;
  await page.route(endpoint, async (route) => {
    methods.push(route.request().method());
    const data = sample(epoch + 4_000 * tick);
    data.host.cpuPercent = [11, 24, 19, 34, 24, 47, 43, 29, 18, 30, null, 26, 19, 35, 29, 22, 36, 25, 30, 21, 28, 22, 34, 25, 26, 23][tick % 26];
    data.host.availableBytes = (9 + Math.sin(tick / 3) * .2) * 1024 ** 3;
    data.host.temperatureC = 51 + Math.sin(tick / 5) * 1.3;
    tick++;
    await route.fulfill({ json: data });
  });
  await page.goto("/runtime?returnTo=%2Fpmr");
  await expect(page.getByRole("heading", { level: 1, name: "System Status" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to PMR" })).toHaveAttribute("href", "/pmr");
  await expect(page.getByRole("button", { name: "Open command palette" })).toBeVisible();
  await expect(host(page)).toContainText("11%");
  for (let index = 1; index < 26; index++) {
    await page.clock.runFor(4_000);
    await expect.poll(() => tick).toBe(index + 1);
  }
  await expect(host(page)).toContainText("23%");
  await expect(host(page)).toContainText("Charging");
  await expect(host(page)).toContainText("Node v24.22.2");
  await expect(receiver(page)).toContainText("99.1 MHz");
  await expect(receiver(page)).toContainText("0% clipped");
  await expect(receiver(page)).toContainText("2 SSE subscriptions");
  await expect(receiver(page)).toContainText("RDS decoded");
  await expect(receiver(page)).toContainText("12 Mb/s negotiated");
  await expect(receiver(page)).toContainText("4.8 MB/s nominal RX");
  await expect(receiver(page).getByRole("link", { name: "USB details" })).toHaveAttribute("href", "#usb-link");
  await expect(page.locator("#usb-link")).toContainText("12 Mb/s");
  await expect(page.getByRole("region", { name: "Current alerts" })).toContainText("Connect the receiver directly");
  await expect(timeline(page).getByRole("listitem")).toHaveCount(4);
  await screenshot(page, "desktop.png");
  await timeline(page).getByLabel("Severity").selectOption("warning");
  await timeline(page).getByLabel("Module").selectOption("usb");
  await expect(timeline(page).getByRole("listitem")).toHaveCount(1);
  await expect(timeline(page)).toContainText("USB link below High-speed");
  await expect(timeline(page)).toContainText("Connect the receiver directly");
  await timeline(page).getByLabel("Severity").selectOption("error");
  await expect(timeline(page)).toContainText("No events match these filters.");
  expect(methods.every((method) => method === "GET")).toBe(true);
  expect(errors).toEqual([]);
});

test("phone layout and the actual download keep diagnostic text and RF frequencies private", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await coherentUsbFixture(page);
  await page.clock.install({ time: epoch });
  let tick = 0;
  await page.route(endpoint, (route) => {
    const data = sample(epoch + 4_000 * tick);
    data.host.cpuPercent = [11, 24, 19, 34, 24, 47, 43, 29, 18, 30, null, 26, 19, 35, 29, 22, 36, 25, 30, 21, 28, 22, 34, 25, 26, 23][tick % 26];
    data.host.temperatureC = 51 + Math.sin(tick / 5) * 1.3;
    tick++;
    return route.fulfill({ json: { ...data, path: "/synthetic/private", token: "synthetic-token" } });
  });
  await page.goto("/runtime");
  await expect(receiver(page)).toContainText("99.1 MHz");
  await expect(timeline(page)).toContainText("ADS-B decoder interrupted");
  await expect(page.locator("#usb-link")).toContainText("12 Mb/s");
  for (let index = 1; index < 12; index++) {
    await page.clock.runFor(4_000);
    await expect.poll(() => tick).toBe(index + 1);
  }
  await expect(host(page)).toContainText("26%");
  await screenshot(page, "mobile.png");
  await page.setViewportSize({ width: 320, height: 720 });
  const downloadButton = page.getByRole("button", { name: "Download safe JSON" });
  for (const control of [refresh(page), downloadButton, timeline(page).getByLabel("Module"), page.getByRole("button", { name: "Refresh diagnostics" })]) {
    await expect(control).toBeVisible();
    const bounds = await control.boundingBox();
    expect(bounds?.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320);
    expect(bounds!.height).toBeGreaterThanOrEqual(40);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  const downloadEvent = page.waitForEvent("download");
  await downloadButton.click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe("hackrf-system-status.json");
  const bytes = await readFile((await download.path())!, "utf8");
  const payload = JSON.parse(bytes);
  expect(payload).toMatchObject({ schemaVersion: 1, node: "v24.22.2", clients: 2, alerts: [{ module: "usb", severity: "warning" }] });
  expect(payload.sessions[0]).toMatchObject({ clipRate: 0, lna: 0 });
  for (const canary of ["freqHz", "99100000", "startedAt", "synthetic-", "/synthetic/", "Hardware revision", "below High-speed", "Connect the receiver"]) expect(bytes.includes(canary)).toBe(false);
});

test("manual refresh supersedes a pending response and never presents last signal after failure", async ({ page }) => {
  let calls = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.clock.install({ time: epoch });
  await page.route(endpoint, async (route) => {
    const call = ++calls;
    if (call === 1) {
      await pending;
      try { await route.fulfill({ json: sample() }); } catch { /* browser aborted the previous request */ }
      return;
    }
    if (call === 3) { await route.fulfill({ status: 503, json: { message: "synthetic-private-upstream" } }); return; }
    const data = sample(epoch + call * 1_000);
    if (call === 2) { data.sessions[0].state = "tuning"; data.historyAvailable = false; }
    else { data.sessions = []; data.clients = 0; data.host.cpuPercent = 0; data.host.temperatureC = null; }
    await route.fulfill({ json: data });
  });
  await page.goto("/runtime");
  await expect.poll(() => calls).toBe(1);
  await refresh(page).click();
  await expect(receiver(page)).toContainText("Tuning");
  await expect(receiver(page)).not.toContainText(/23.8|0% clipped|RDS decoded/);
  await expect(timeline(page)).toContainText("Event history unavailable");
  await expect(timeline(page)).not.toContainText("FM receiver active");
  release();
  await refresh(page).click();
  await expect(page.getByText("Live status unavailable", { exact: true })).toBeVisible();
  await expect(receiver(page)).not.toContainText(/99.1 MHz|Tuning|RDS decoded/);
  await expect(page.getByRole("button", { name: "Download safe JSON" })).toBeDisabled();
  await expect(page.getByText("synthetic-private-upstream")).toHaveCount(0);
  await refresh(page).click();
  await expect(receiver(page)).toContainText("No receiver sessions");
  await expect(receiver(page)).toContainText("0 SSE subscriptions");
  await expect(host(page)).toContainText("0%");
  await expect(host(page).getByText("Unavailable", { exact: true })).toBeVisible();
});

test("a hidden console stops polling and does not restore stale readings before the foreground sample", async ({ page }) => {
  let calls = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.clock.install({ time: epoch });
  await page.route(endpoint, async (route) => {
    const call = ++calls;
    if (call > 1) await pending;
    const data = sample(epoch + call * 1_000);
    if (call > 1) data.sessions = [];
    await route.fulfill({ json: data });
  });
  await page.goto("/runtime");
  await expect(receiver(page)).toContainText("99.1 MHz");
  const setVisibility = (state: DocumentVisibilityState) => page.evaluate((visibility) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: visibility });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
  await setVisibility("hidden");
  await expect(page.getByText("Updates paused", { exact: true })).toBeVisible();
  await page.clock.runFor(12_000);
  expect(calls).toBe(1);
  await setVisibility("visible");
  await expect.poll(() => calls).toBe(2);
  try {
    await expect(receiver(page)).not.toContainText("99.1 MHz");
    await expect(page.getByRole("button", { name: "Download safe JSON" })).toBeDisabled();
  } finally { release(); }
  await expect(receiver(page)).toContainText("No receiver sessions");
});

test("legacy diagnostics stay folded and only probe on explicit refresh", async ({ page }) => {
  let probes = 0;
  await page.clock.install({ time: epoch });
  await page.route(endpoint, (route) => route.fulfill({ json: sample() }));
  await page.route("**/api/runtime/diagnostics", async (route) => {
    probes++;
    await route.fulfill({ json: {
      generatedAt: "2027-01-01T10:00:00Z", app: { name: "HackRF WebUI", version: "1.4.0" }, system: { node: "v24.22.2", platform: "linux", arch: "x64", cpus: 8 },
      modes: { simulator: true, replay: true }, warnings: [], hardware: { state: "connected", product: "Synthetic receiver", message: "Synthetic hardware detail" }, paths: { captures: { path: "/synthetic/captures", exists: true, writable: true } },
      services: { ais: { state: "stopped", message: "Synthetic AIS detail" }, adsb: { state: "stopped", message: "Synthetic ADS-B detail" } },
    } });
  });
  await page.goto("/runtime#usb-link");
  await expect(page.locator("#usb-link").getByRole("heading", { name: "USB link" })).toBeInViewport();
  await expect(diagnostics(page).getByRole("heading", { name: "Runtime diagnostics" })).toBeVisible();
  await expect(diagnostics(page).getByText("/synthetic/captures")).toBeHidden();
  await expect(host(page)).toContainText("23%");
  await page.clock.runFor(12_000);
  expect(probes).toBe(0);
  await diagnostics(page).getByRole("button", { name: "Refresh diagnostics" }).click();
  await expect(diagnostics(page).locator("time")).toHaveAttribute("datetime", "2027-01-01T10:00:00Z");
  await expect(diagnostics(page).getByText("/synthetic/captures")).toBeVisible();
  await diagnostics(page).getByText("Technical snapshot", { exact: true }).click();
  await expect(diagnostics(page).getByText("/synthetic/captures")).toBeHidden();
  await page.clock.runFor(12_000);
  expect(probes).toBe(1);
});

test("external power is shown without a battery", async ({ page }) => {
  const data = sample();
  data.host = { ...data.host, mainsOnline: true, battery: null };
  await coherentUsbFixture(page);
  await page.route(endpoint, route => route.fulfill({ json: data }));
  await page.goto("/runtime");
  await expect(host(page)).toContainText("External power connected", { timeout: 3500 });
  await expect(host(page)).not.toContainText("Charging");
  await expect(host(page)).not.toContainText("Battery state unknown");
});
