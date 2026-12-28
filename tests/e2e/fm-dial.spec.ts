import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("hackrf-webui.location.v2", JSON.stringify({
      version: 2, configured: true, sourceMode: "catalog", gpsdFallbackMode: "catalog",
      catalogScope: { regionId: "europe", regionName: "Europe", countryId: "spain", countryCode: "ES",
        countryName: "Spain", cityId: "es-bilbao", cityName: "Bilbao", latitude: 43.26, longitude: -2.93 },
      mapPin: null, updatedAt: new Date().toISOString(),
    }));
  });
});

const endpoint = "/api/radio/sessions";
test.beforeEach(async ({ request }) => {
  expect((await (await request.get("/api/hardware")).json()).product).toBe("HackRF Simulator");
  expect((await (await request.get(endpoint)).json()).sessions).toEqual([]);
});

test.afterEach(async ({ request }) => {
  if ((await (await request.get("/api/hardware")).json()).product !== "HackRF Simulator") return;
  for (const { id } of (await (await request.get(endpoint)).json()).sessions) {
    await request.delete(`${endpoint}/${id}`);
  }
});

test("dial edits do not tune until submitted; seek and cancel preserve the FM session", async ({ page, request }) => {
  await page.goto("/fm");
  const dial = page.getByLabel("Dial frequency in MHz");
  await dial.fill("99,95");
  expect((await (await request.get(endpoint)).json()).sessions).toEqual([]);
  await dial.press("Enter");
  const bar = page.getByRole("region", { name: "Active receiver" });
  await expect(bar).toContainText("99.95 MHz");
  const active = async () => (await (await request.get(endpoint)).json()).sessions[0];
  const { id, streamId } = await active();
  await page.getByLabel("FM tuning step").selectOption("50000");
  const scale = page.getByRole("slider", { name: "FM dial" });
  await scale.press("ArrowLeft");
  await expect.poll(async () => (await active()).activeStation.freqMhz).toBe(99.9);
  await expect(page.getByLabel("Live FM quality")).toContainText("dBFS");
  await page.getByRole("button", { name: "Seek higher signal" }).click();
  await expect.poll(async () => (await active()).activeStation.freqMhz).toBe(100.5);
  await expect(dial).toHaveValue("100.50");
  await expect(page.getByRole("complementary", { name: "Station details" }).getByRole("heading")).toContainText("100.5");
  await expect(page.getByRole("complementary", { name: "Station details" }).getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Seek lower signal" }).click();
  await page.getByRole("button", { name: "Cancel seek" }).click();
  await expect.poll(async () => (await active()).seeking).toBeNull();
  expect(await active()).toMatchObject({ id, streamId, activeStation: { freqMhz: 100.5 } });
  await expect(bar.locator("audio")).toHaveCount(1);
  await dial.fill("108.2");
  await dial.press("Enter");
  await expect(page.getByText("Enter 64 to 108 MHz.")).toBeVisible();
  expect((await active()).activeStation.freqMhz).toBe(100.5);
});

test("gain presets are local drafts; Apply compares the same station only", async ({ page, request }) => {
  await page.goto("/fm");
  const dial = page.getByLabel("Dial frequency in MHz");
  await dial.fill("99.9");
  await dial.press("Enter");
  await expect(page.getByLabel("Live FM quality")).toContainText("dBFS");
  const lna = page.getByRole("slider", { name: "FM LNA gain" });
  await lna.press("ArrowRight");
  await page.getByLabel("Profile name").fill("Desk");
  await page.getByRole("button", { name: "Save profile" }).click();
  await lna.press("ArrowLeft");
  await page.getByRole("button", { name: "Load Desk" }).click();
  await expect(lna).toHaveValue("32");
  const current = async () => (await (await request.get(endpoint)).json()).sessions[0];
  expect((await current()).controls.lna).toBe(24);
  await page.getByRole("button", { name: "Apply to live FM" }).click();
  await expect.poll(async () => (await current()).controls.lna).toBe(32);
  await expect(page.getByLabel("Gain comparison")).toContainText("dBFS");
  await dial.fill("100.5");
  await dial.press("Enter");
  await expect.poll(async () => (await current()).activeStation.freqMhz).toBe(100.5);
  await expect(page.getByLabel("Gain comparison")).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "Load Desk" })).toBeVisible();
});

test("touch-sized FM dial fits a phone alongside catalog and spectrum controls", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/fm");
  await expect(page.getByText("Euskadi Irratia").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Seek lower signal" })).toBeDisabled();
  await page.getByLabel("Dial frequency in MHz").fill("99.9");
  await page.getByRole("button", { name: "Tune dial" }).click();
  await expect(page.getByLabel("Live FM quality")).toBeVisible();
  for (const name of ["Tune dial", "Step down", "Step up", "Seek lower signal", "Seek higher signal"]) {
    const button = page.getByRole("button", { name, exact: true });
    const rect = await button.boundingBox();
    expect(rect && rect.x >= 0 && rect.x + rect.width <= 360 && rect.height >= 36).toBeTruthy();
    await button.click({ trial: true });
  }
  await expect(page.getByRole("slider", { name: "FM dial" })).toBeVisible();
  const stations = page.getByLabel("FM stations", { exact: true });
  await stations.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect.poll(() => stations.evaluate((el) => {
    const last = el.querySelectorAll("[data-station-id]");
    const row = last[last.length - 1]?.getBoundingClientRect();
    return !!row && row.bottom <= el.getBoundingClientRect().bottom + 1 && row.top >= el.getBoundingClientRect().top;
  })).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test("open spectrum keeps FM stations usable and the waterfall reachable on small screens", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/fm");
  const dial = page.getByLabel("Dial frequency in MHz");
  await dial.fill("99.9");
  await dial.press("Enter");
  await expect(page.getByLabel("Live FM quality")).toBeVisible();
  const main = page.getByRole("main");
  const list = page.getByLabel("FM stations", { exact: true });
  await main.getByRole("button", { name: "Open", exact: true }).click();
  const waterfall = main.locator("canvas").last();
  await expect(waterfall).toBeVisible();
  for (const [width, height] of [[360, 740], [320, 568], [844, 390], [1366, 768]]) {
    await page.setViewportSize({ width, height });
    const first = list.getByRole("button", { name: /^Listen to/ }).first();
    await expect.poll(() => list.evaluate((el) => el.clientHeight)).toBeGreaterThanOrEqual(76);
    await first.click({ trial: true });
    await expect.poll(() => waterfall.evaluate((chart) => {
      const main = chart.closest("main")!;
      chart.scrollIntoView({ block: "center" });
      const area = main.getBoundingClientRect();
      const box = chart.getBoundingClientRect();
      return { width: window.innerWidth, visible: box.top >= area.top - 1 && box.bottom <= area.bottom + 1 &&
        box.right <= area.right + 1 && box.left >= area.left - 1, overflow: main.scrollWidth - main.clientWidth };
    })).toEqual({ width, visible: true, overflow: 0 });
    await main.getByRole("button", { name: "Hide", exact: true }).click({ trial: true });
  }
  await main.getByRole("button", { name: "Expand", exact: true }).click();
  await expect.poll(() => list.evaluate((el) => el.clientHeight)).toBeGreaterThanOrEqual(76);
  await main.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(dial).toBeInViewport();
  await expect(dial).toHaveValue("99.90");
});

test("wheel and drag use the dial step, not the current station list", async ({ page, request }) => {
  await page.goto("/fm");
  const dial = page.getByLabel("Dial frequency in MHz");
  await dial.fill("99.9");
  await dial.press("Enter");
  await expect(page.getByLabel("Live FM quality")).toBeVisible();
  const active = async () => (await (await request.get(endpoint)).json()).sessions[0];
  const scale = page.getByRole("slider", { name: "FM dial" });
  await scale.hover();
  await page.mouse.wheel(0, -100);
  await expect.poll(async () => (await active()).activeStation.freqMhz).toBe(100);
  const rect = (await scale.boundingBox())!;
  await page.mouse.move(rect.x + rect.width * .5, rect.y + 20);
  await page.mouse.down();
  await page.mouse.move(rect.x + rect.width * .4, rect.y + 20, { steps: 4 });
  expect((await active()).activeStation.freqMhz).toBe(100);
  await page.mouse.up();
  await expect.poll(async () => (await active()).activeStation.freqMhz).toBe(100.2);
  await expect(page.getByLabel("Live FM quality")).toBeVisible();
  await expect(page.getByText("FM active", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("button", { name: "Hide", exact: true })).toBeVisible();
});

test("FM spectrum follows the confirmed receiver, not an old independent poll, and expires with the feed", async ({ page, request }) => {
  // Hold a valid previous spectrum at the legacy HTTP boundary after retuning.
  await page.addInitScript(() => {
    const Source = window.EventSource;
    window.EventSource = class extends Source {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (String(url).includes("/api/radio/sessions/")) {
          window.addEventListener("freeze-fm", () => this.close());
        }
      }
    };
  });
  await page.goto("/fm");
  const dial = page.getByLabel("Dial frequency in MHz");
  const main = page.getByRole("main");
  const meter = page.getByLabel("Live FM quality");
  await dial.fill("99.9");
  await dial.press("Enter");
  await expect(meter).toContainText(/Floor\s*-?[\d.]+ dB rel/);
  const stale = await (await request.get("/api/spectrum")).json();
  expect(stale.frame.centerFreqHz).toBe(99_900_000);
  let polls = 0;
  await page.route("**/api/spectrum", (route) => {
    polls++;
    return route.fulfill({ json: stale });
  });
  await main.getByRole("button", { name: "Open", exact: true }).click();
  const oldCenter = main.getByText("99.900 MHz", { exact: true }).first();
  const newCenter = main.getByText("100.500 MHz", { exact: true }).first();
  await expect(oldCenter).toBeVisible();
  await dial.fill("100.5");
  await dial.press("Enter");
  await expect(dial).toHaveValue("100.50");
  await expect(meter).toContainText(/Floor\s*-?[\d.]+ dB rel/);
  await expect(newCenter).toBeVisible();
  await expect(oldCenter).toHaveCount(0);
  expect(polls).toBe(0);
  // Stop both sources of session updates, without changing the radio.
  await page.route("**/api/radio/sessions", (route) => route.abort());
  await page.evaluate(() => window.dispatchEvent(new Event("freeze-fm")));
  await expect(meter).toHaveCount(0);
  await expect(newCenter).toHaveCount(0);
  await expect(main.getByText(/Waiting for a fresh FM spectrum/)).toBeVisible();
  await page.unroute("**/api/radio/sessions");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(newCenter).toBeVisible();
  await expect(meter).toBeVisible();
});

test("loading replay cannot move the scale out from under the pointer", async ({ page }) => {
  let resume!: () => void;
  const gate = new Promise<void>((done) => { resume = done; });
  await page.route("**/fm-replay.js", async (route) => { await gate; await route.continue(); });
  await page.goto("/fm");
  const dial = page.getByLabel("Dial frequency in MHz");
  await dial.fill("99.9");
  await dial.press("Enter");
  const scale = page.getByRole("slider", { name: "FM dial" });
  await expect(page.getByLabel("Live FM quality")).toBeVisible();
  await scale.hover();
  const start = await scale.boundingBox();
  resume();
  await expect(page.getByRole("group", { name: "FM replay" })).toBeVisible();
  expect(Math.abs((await scale.boundingBox())!.y - start!.y)).toBeLessThan(2);
  await page.mouse.wheel(0, -100);
  await expect(page.getByRole("region", { name: "Active receiver" })).toContainText("100 MHz");
});
