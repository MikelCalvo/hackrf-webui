import { expect, test, type Page } from "@playwright/test";

const api = "/api/library";
const sessions = "/api/radio/sessions";
const controls = { lna: 16, vga: 12, audioGain: 2 };
const library = (page: Page) => page.getByRole("dialog", { name: "Station library" });
const palette = (page: Page) => page.getByRole("dialog", { name: "Command palette" });
const search = (page: Page) => palette(page).getByRole("combobox", { name: "Search commands" });
function seedLocation() {
  localStorage.setItem("hackrf-webui.location.v2", JSON.stringify({
    version: 2, configured: true, sourceMode: "catalog", gpsdFallbackMode: "catalog",
    catalogScope: { regionId: "europe", regionName: "Europe", countryId: "spain", countryCode: "ES",
      countryName: "Spain", cityId: "es-bilbao", cityName: "Bilbao", latitude: 43.26, longitude: -2.93 },
    mapPin: null, updatedAt: "2026-08-12T00:00:00.000Z",
  }));
}
async function open(page: Page) {
  const trigger = page.getByRole("button", { name: "Open station library" });
  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(library(page)).toBeVisible();
}

test.beforeEach(async ({ request, page }) => {
  expect((await (await request.get("/api/hardware")).json()).product).toBe("HackRF Simulator");
  expect((await (await request.get(sessions)).json()).sessions).toEqual([]);
  await page.addInitScript(seedLocation);
  await page.route(/https?:\/\/(?!127\.0\.0\.1:)/, (route) => route.abort());
});

test.afterEach(async ({ request }) => {
  if ((await (await request.get("/api/hardware")).json()).product !== "HackRF Simulator") return;
  for (const { id } of (await (await request.get(sessions)).json()).sessions) await request.delete(`${sessions}/${encodeURIComponent(id)}`);
  const state = await request.get(api);
  if (!state.ok()) return;
  const { favorites, folders } = await state.json();
  for (const row of favorites) await request.post(api, { data: { op: "remove", module: row.module, freqHz: row.freqHz } });
  for (const row of folders) await request.post(api, { data: { op: "delete-folder", id: row.id } });
});

test("selected stars, ordering and JSON roundtrip refresh a second client without tuning", async ({ page, browser, baseURL, request }) => {
  const other = await browser.newContext({ baseURL });
  try {
    const second = await other.newPage();
    await second.addInitScript(seedLocation);
    await second.route(/https?:\/\/(?!127\.0\.0\.1:)/, (route) => route.abort());
    await second.setViewportSize({ width: 360, height: 640 });
    await Promise.all([page.goto("/settings"), second.goto("/settings")]);
    await open(second);
    await expect(library(second)).toContainText("No favorites yet");
    const radioWrites: string[] = [];
    page.on("request", (req) => {
      if (new URL(req.url()).pathname.startsWith(sessions) && req.method() !== "GET") radioWrites.push(req.method());
    });
    await expect(page.getByRole("button", { name: "Open command palette" })).toBeEnabled();
    for (const freq of ["101.9", "100.5"]) {
      await page.keyboard.press("Control+k");
      await search(page).fill(freq);
      await expect(palette(page).getByRole("option", { name: new RegExp(`^Tune ${freq} MHz`) })).toBeVisible();
      await palette(page).getByRole("button", { name: `Add FM ${freq} MHz to favorites` }).click();
      await expect(palette(page).getByRole("button", { name: `Remove FM ${freq} MHz from favorites` })).toBeVisible();
      await page.keyboard.press("Escape");
    }
    await expect(library(second).getByRole("button", { name: /Tune FM 100.5 MHz/ })).toBeVisible();
    await expect(library(second)).toBeInViewport({ ratio: 0.99 });
    await open(page);
    const panel = library(page);
    const rows = panel.getByRole("list", { name: "Unfiled favorites" }).getByRole("button", { name: /^Tune / });
    await expect(rows).toHaveText([/FM 101.9 MHz/, /FM 100.5 MHz/]);
    const up = panel.getByRole("button", { name: "Move FM 100.5 MHz up" });
    await up.focus();
    await up.press("Enter");
    await expect(rows).toHaveText([/FM 100.5 MHz/, /FM 101.9 MHz/]);
    await panel.getByLabel("Drag FM 100.5 MHz").dragTo(panel.getByLabel("Drag FM 101.9 MHz"));
    await expect(rows).toHaveText([/FM 101.9 MHz/, /FM 100.5 MHz/]);
    await panel.getByRole("textbox", { name: "Folder name" }).fill("Local news");
    await panel.getByRole("button", { name: "Create folder" }).click();
    await panel.getByRole("button", { name: "Edit FM 101.9 MHz" }).click();
    await panel.getByRole("combobox", { name: "Folder", exact: true }).selectOption({ label: "Local news" });
    await panel.getByRole("combobox", { name: "Color", exact: true }).selectOption("green");
    await panel.getByLabel("Notes", { exact: true }).fill("Morning bulletin");
    await panel.getByRole("button", { name: "Save favorite" }).click();
    await expect(library(second).getByRole("list", { name: "Local news favorites" })).toContainText("Morning bulletin");
    const [download] = await Promise.all([page.waitForEvent("download"), panel.getByRole("button", { name: "Export JSON" }).click()]);
    const diskPath = await download.path();
    const file = panel.getByLabel("Import JSON");
    const before = await (await request.get(api)).json();
    await file.setInputFiles({ name: "invalid.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({
      version: 1, folders: [{ id: "bad", name: "Should not be created" }], favorites: [{ module: "fm", freqHz: 999 }],
    })) });
    await expect(panel.getByRole("alert")).toContainText(/invalid/i);
    expect(await (await request.get(api)).json()).toEqual(before);
    await file.setInputFiles(diskPath);
    await expect(panel.getByRole("status")).toContainText(/0 favorites added/);
    expect(await (await request.get(api)).json()).toEqual(before);
    await second.reload();
    await open(second);
    await expect(library(second).getByRole("list", { name: "Local news favorites" })).toContainText("Morning bulletin");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Open station library" })).toBeFocused();
    await page.keyboard.press("Control+k");
    await search(page).fill("Morning bulletin");
    await expect(palette(page).getByRole("option", { name: /FM 101.9 MHz.*Favorite/ })).toBeVisible();
    expect(radioWrites).toEqual([]);
    expect((await (await request.get(sessions)).json()).sessions).toEqual([]);
    await search(page).press("Enter");
    await expect(page.getByRole("region", { name: "Active receiver" })).toContainText("101.9 MHz");
    expect(radioWrites).toEqual(["POST"]);
  } finally { await other.close(); }
});

test("a selected PMR channel stars without starting or creating a scan", async ({ request, page }) => {
  await page.goto("/pmr");
  await page.locator('[data-channel-id="pmr446-1"]').getByText("446.00625", { exact: true }).click();
  const star = page.getByRole("button", { name: "Add CH1 to favorites", exact: true });
  await expect(star).toBeVisible();
  await star.click();
  expect((await (await request.get(sessions)).json()).sessions).toEqual([]);
  await open(page);
  await library(page).getByRole("button", { name: /^Tune CH1/ }).click();
  await expect(page.getByRole("region", { name: "Active receiver" })).toContainText("446.00625 MHz");
  const { sessions: active } = await (await request.get(sessions)).json();
  expect(active).toHaveLength(1);
  expect(active[0]).toMatchObject({ kind: "narrowband", module: "pmr", mode: "manual" });
  const { recents } = await (await request.get(api)).json();
  expect(recents[0]).toMatchObject({ module: "pmr", freqHz: 446_006_250 });
});

test("recents only include confirmed station tunes, never seek IDs or telemetry repeats", async ({ request, page }) => {
  const station = (id: string, name: string, freqMhz: number) => ({ id, name, freqMhz });
  const first = station("fixture-first", "First fixture", 96.1);
  const response = await request.post(sessions, { data: { kind: "fm", module: "fm", station: first, controls } });
  await expect(response).toBeOK();
  const { id } = await response.json();
  const tune = async (target: ReturnType<typeof station>) => {
    await expect(await request.patch(`${sessions}/${id}`, { data: { station: target } })).toBeOK();
    await expect.poll(async () => (await (await request.get(`${sessions}/${id}`)).json()).activeStation?.id).toBe(target.id);
  };
  const recent = async () => {
    const result = await request.get(api);
    expect(result.status()).toBe(200);
    return (await result.json()).recents.map((row: { sourceId: string }) => row.sourceId);
  };
  await expect.poll(recent).toContain(first.id);
  for (const [stepId, freq] of [["seek:sample-1", 96.2], ["seek:any-other-prefix-suffix", 96.3]] as const) {
    await tune(station(stepId, "Exploratory fixture", freq));
    expect(await recent()).not.toContain(stepId);
  }
  await tune(station("fixture-final", "Final fixture", 96.3));
  await expect.poll(async () => (await recent()).slice(0, 2)).toEqual(["fixture-final", first.id]);
  await page.goto("/settings");
  const star = page.getByRole("button", { name: "Add current station Final fixture to favorites" });
  await star.click();
  await expect(page.getByRole("button", { name: "Remove current station Final fixture from favorites" })).toHaveAttribute("aria-pressed", "true");
  await open(page);
  await library(page).getByRole("button", { name: "Recents", exact: true }).click();
  await expect(library(page).getByRole("button", { name: /^Tune Final fixture/ })).toBeVisible();
  expect((await recent()).filter((value: string) => value === "fixture-final")).toHaveLength(1);
});

test("a signal found on the dial can be starred on mobile and seen on another dial without retuning", async ({ page, browser, request, baseURL }) => {
  const other = await browser.newContext({ baseURL });
  try {
    await page.setViewportSize({ width: 360, height: 740 });
    const second = await other.newPage();
    await second.addInitScript(seedLocation);
    await Promise.all([page.goto("/fm"), second.goto("/fm")]);
    await page.getByLabel("Dial frequency in MHz").fill("99.9");
    await page.getByRole("button", { name: "Tune dial" }).click();
    await expect(page.getByLabel("Live FM quality")).toBeVisible();
    const owner = async () => (await (await request.get(sessions)).json()).sessions[0];
    const { id, streamId } = await owner();
    await page.getByRole("button", { name: "Seek higher signal" }).click();
    await expect.poll(async () => (await owner()).activeStation.freqMhz).toBe(100.5);
    await page.getByRole("button", { name: /Add current station .* to favorites/ }).click();
    await expect(second.locator('.fm-scale [data-favorite="true"]')).toHaveCount(1, { timeout: 10000 });
    await expect(second.getByLabel("Dial frequency in MHz")).toHaveValue("100.50");
    const header = page.getByRole("banner");
    for (const w of [360, 320, 640, 1024, 1366]) {
      await page.setViewportSize({ width: w, height: 760 });
      await expect.poll(() => header.evaluate((el) => Array.from(el.querySelectorAll("button,a"))
        .filter((node) => {
          const box = node.getBoundingClientRect();
          return box.width && (box.x < 0 || box.right > window.innerWidth + 1 ||
            !node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)));
        }).map((node) => node.getAttribute("aria-label")))).toEqual([]);
    }
    const state = await (await request.get(api)).json();
    expect(state.recents[0]).toMatchObject({ freqHz: 100_500_000, module: "fm" });
    expect(state.recents.some((row: { sourceId: string }) => row.sourceId.startsWith("seek:"))).toBe(false);
    expect(await owner()).toMatchObject({ id, streamId, activeStation: { freqMhz: 100.5 } });
    await expect(page.getByRole("button", { name: /^USB link:/ })).toBeVisible();
  } finally { await other.close(); }
});
