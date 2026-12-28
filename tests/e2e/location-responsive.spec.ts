import { expect, test, type Locator, type Page } from "@playwright/test";

import { APP_LOCATION_KEY, createEmptyStoredAppLocation } from "../../src/lib/location";

const dialogName = "Configure operating location";
const gpsdWithoutFix = {
  available: true, host: "127.0.0.1", port: 2947, activeDevices: 1, fixState: "no-fix",
  latitude: null, longitude: null, device: null, time: null,
};

test.beforeEach(async ({ context }) => {
  await context.route(/^https?:\/\/(?!127\.0\.0\.1(?::\d+)?\/)/, (route) => route.abort());
});

const savedLocation = {
  ...createEmptyStoredAppLocation(),
  configured: true,
  sourceMode: "map" as const,
  mapPin: { latitude: 43.263, longitude: -2.935 },
  updatedAt: "2026-08-12T00:00:00.000Z",
};

async function seedLocation(page: Page) {
  await page.addInitScript(({ key, value }) => localStorage.setItem(key, JSON.stringify(value)), {
    key: APP_LOCATION_KEY,
    value: savedLocation,
  });
}

function readLocation(page: Page) {
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "null"), APP_LOCATION_KEY);
}

async function expectInsideViewport(control: Locator) {
  await expect(control).toBeInViewport({ ratio: 0.99 });
}

for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }, { width: 768, height: 1024 }]) {
  test(`first use can select and save a city at ${viewport.width}×${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/fm");
    const dialog = page.getByRole("dialog", { name: dialogName });
    await expectInsideViewport(dialog);
    const search = dialog.getByRole("textbox", { name: "Search catalog scope" });
    await expectInsideViewport(search);
    await search.fill("Spain", { timeout: 4000 });
    await dialog.getByRole("button", { name: /^Spain\b/ }).click({ timeout: 4000 });
    const city = dialog.getByRole("textbox", { name: "Search city" });
    await city.fill("Bilbao", { timeout: 4000 });
    await dialog.getByRole("button", { name: /^Bilbao\b/ }).click({ timeout: 4000 });
    const save = dialog.getByRole("button", { name: "Save location" });
    await expectInsideViewport(save);
    await save.click();
    await expect(dialog).toHaveCount(0);
    expect(await readLocation(page)).toMatchObject({ configured: true, sourceMode: "catalog", catalogScope: { countryId: "spain", cityName: "Bilbao" } });
    await page.reload();
    await expect(page.getByTitle("Edit global operating location")).toContainText("Bilbao");
    await expect(dialog).toHaveCount(0);
  });
}

test("first use requires an explicit choice and Escape does not skip", async ({ page }) => {
  await page.goto("/fm");
  const dialog = page.getByRole("dialog", { name: dialogName });
  const skip = dialog.getByRole("button", { name: "Skip for now" });
  await expect(skip).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Save location" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  expect(await readLocation(page)).toBeNull();
  await skip.click();
  await expect(dialog).toHaveCount(0);
  expect(await readLocation(page)).toMatchObject({ configured: false });
  await page.reload();
  await expect(page.getByTitle("Edit global operating location")).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

test("editing never exposes skip and Cancel preserves the saved location", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedLocation(page);
  await page.goto("/fm");
  const opener = page.getByTitle("Edit global operating location");
  await opener.click();
  const dialog = page.getByRole("dialog", { name: dialogName });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Skip for now" })).toHaveCount(0);
  await dialog.getByRole("button", { name: /^Catalog\b/ }).click();
  await dialog.getByRole("textbox", { name: "Search catalog scope" }).fill("Germany");
  await dialog.getByRole("button", { name: /^Germany\b/ }).click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(opener).toBeFocused();
  expect(await readLocation(page)).toEqual(savedLocation);
});

test("editing a legacy draft with a saved pin cannot skip or erase it", async ({ page }) => {
  const legacy = { ...savedLocation, configured: false };
  await page.addInitScript(({ key, value }) => localStorage.setItem(key, JSON.stringify(value)), { key: APP_LOCATION_KEY, value: legacy });
  await page.goto("/fm");
  await page.getByTitle("Edit global operating location").click();
  const dialog = page.getByRole("dialog", { name: dialogName });
  await expect(dialog.getByRole("button", { name: "Skip for now" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(await readLocation(page)).toEqual(legacy);
});

test("editing traps Tab in both directions and Escape restores the opener without saving", async ({ page }) => {
  await seedLocation(page);
  await page.goto("/fm");
  const opener = page.getByTitle("Edit global operating location");
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: dialogName });
  await expect(dialog.getByRole("heading", { name: dialogName })).toBeFocused();
  const first = dialog.getByRole("button", { name: /^Catalog\b/ });
  const last = dialog.getByRole("button", { name: "Save location" });
  await page.keyboard.press("Shift+Tab");
  await expect(last).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(first).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(last).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  expect(await readLocation(page)).toEqual(savedLocation);
});

test("map pin needs a real pair and can be saved using the map in landscape", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await page.goto("/fm");
  const dialog = page.getByRole("dialog", { name: dialogName });
  await dialog.getByRole("button", { name: /^Map pin\b/ }).click();
  const save = dialog.getByRole("button", { name: "Save location" });
  await expect(save).toBeDisabled();
  const lat = dialog.getByRole("textbox", { name: "Latitude" });
  const lon = dialog.getByRole("textbox", { name: "Longitude" });
  await lat.fill("43.263");
  await expect(save).toBeDisabled();
  await lon.fill("-2.935");
  await expect(save).toBeEnabled();
  await lon.fill("181");
  await expect(save).toBeDisabled();
  await dialog.locator(".leaflet-container").click({ timeout: 4000 });
  await expect(save).toBeEnabled();
  await expectInsideViewport(save);
  await save.click();
  expect(await readLocation(page)).toMatchObject({ configured: true, sourceMode: "map", mapPin: { latitude: expect.any(Number), longitude: expect.any(Number) } });
});

test("GPSD can save an explicit no-fallback policy while waiting for a fix", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/location/gpsd", (route) => route.fulfill({ json: gpsdWithoutFix }));
  await page.goto("/fm");
  const dialog = page.getByRole("dialog", { name: dialogName });
  await dialog.getByRole("button", { name: /^GPSD\b/ }).click();
  await expect(dialog.getByText(/waiting for a satellite fix/i)).toBeVisible();
  const save = dialog.getByRole("button", { name: "Save location" });
  await expect(save).toBeDisabled();
  await dialog.getByRole("button", { name: "No fallback" }).click({ timeout: 4000 });
  await expectInsideViewport(save);
  await save.click();
  expect(await readLocation(page)).toMatchObject({ configured: true, sourceMode: "gpsd", gpsdFallbackMode: "none", mapPin: null });
});

test("GPSD keeps the country-only scope and shows the live fix while editing a fallback pin", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const live = { ...gpsdWithoutFix, fixState: "3d", latitude: 12.3456789, longitude: -45.6789123, time: "2026-08-12T01:23:45Z" };
  await page.route("**/api/location/gpsd", (route) => route.fulfill({ json: live }));
  await page.goto("/fm");
  const dialog = page.getByRole("dialog", { name: dialogName });
  await dialog.getByRole("group", { name: "Position source" }).getByRole("button", { name: "GPSD" }).click();
  const save = dialog.getByRole("button", { name: "Save location" });
  const search = dialog.getByRole("textbox", { name: "Search fallback catalog scope" });
  await search.fill("Spain");
  await search.press("Tab");
  const country = dialog.getByRole("button", { name: /^Spain\b/ });
  await expect(country).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("textbox", { name: "Search fallback city" })).toBeFocused();
  await dialog.getByRole("button", { name: /^All cities/ }).click();
  await expect(save).toBeEnabled();
  await dialog.getByText("GPSD details", { exact: true }).click();
  await expect(dialog.getByText(live.time, { exact: true })).toBeVisible();
  await dialog.getByRole("group", { name: "GPSD fallback" }).getByRole("button", { name: "Map pin" }).click();
  await dialog.getByRole("button", { name: "Use GPS fix" }).click();
  await dialog.getByRole("textbox", { name: "Latitude" }).fill("-12,5");
  await save.click();
  expect(await readLocation(page)).toMatchObject({
    sourceMode: "gpsd", gpsdFallbackMode: "map", mapPin: { latitude: -12.5, longitude: live.longitude },
    catalogScope: { countryId: "spain", cityId: null },
  });
});

test("saving a different source does not discard an existing pin", async ({ page }) => {
  const pinned = { ...savedLocation, mapPin: { latitude: 12.3456789, longitude: -45.6789123 } };
  await page.addInitScript(({ key, value }) => localStorage.setItem(key, JSON.stringify(value)), { key: APP_LOCATION_KEY, value: pinned });
  await page.goto("/fm");
  await page.getByTitle("Edit global operating location").click();
  const dialog = page.getByRole("dialog", { name: dialogName });
  await dialog.getByRole("textbox", { name: "Longitude" }).clear();
  await dialog.getByRole("button", { name: /^Catalog\b/ }).click();
  await dialog.getByRole("textbox", { name: "Search catalog scope" }).fill("Germany");
  await dialog.getByRole("button", { name: /^Germany\b/ }).click();
  await dialog.getByRole("button", { name: "Save location" }).click();
  expect(await readLocation(page)).toMatchObject({ sourceMode: "catalog", mapPin: pinned.mapPin });
});

test("mobile Settings section menu keeps operational controls reachable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedLocation(page);
  await page.goto("/settings");
  const menu = page.getByRole("combobox", { name: "Settings section" });
  await expectInsideViewport(menu);
  await expectInsideViewport(page.getByRole("combobox", { name: "Default module" }));
  const toggle = await page.getByRole("switch", { name: "Restore last operational module" }).boundingBox();
  expect(toggle?.height).toBeGreaterThanOrEqual(44);
  await menu.selectOption("ai");
  const hotwords = page.getByRole("textbox", { name: "AI hotwords" });
  await hotwords.scrollIntoViewIfNeeded();
  await expectInsideViewport(hotwords);
  await menu.selectOption("diagnostics");
  const refresh = page.getByRole("button", { name: /^Refresh diagnostics/ });
  await refresh.click({ timeout: 4000 });
});

test("runtime diagnostics returns to the exact previous module URL", async ({ page }) => {
  await seedLocation(page);
  await page.goto("/settings?context=return#panel");
  await page.getByRole("link", { name: /^Runtime status:/ }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("heading", { name: "Runtime diagnostics" })).toBeVisible();
  const back = page.getByRole("link", { name: "Back to Settings" });
  await expectInsideViewport(back);
  await back.press("Enter", { timeout: 4000 });
  await expect(page).toHaveURL(/\/settings\?context=return#panel$/);
  await page.goto("/runtime");
  const directBack = page.getByRole("link", { name: "Back to FM" });
  await expect(directBack).toHaveAttribute("href", "/fm");
  const from = "/settings?context=return#panel";
  await page.goto(`/runtime?returnTo=${encodeURIComponent(from)}`);
  await expect(page.getByRole("link", { name: "Back to Settings" })).toHaveAttribute("href", from);
  await page.goto(`/runtime?returnTo=${encodeURIComponent("//example.invalid/settings")}`);
  await expect(directBack).toHaveAttribute("href", "/fm");
});

test("coverage returns to the exact FM URL and has a direct-entry fallback", async ({ page }) => {
  await seedLocation(page);
  await page.goto("/fm?context=return#filters");
  await page.getByRole("link", { name: /Coverage.*FM global map/ }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("heading", { name: "Global catalog coverage" })).toBeVisible();
  const back = page.getByRole("link", { name: "Back to FM" });
  await expectInsideViewport(back);
  await back.click({ timeout: 4000 });
  await expect(page).toHaveURL(/\/fm\?context=return#filters$/);
  await page.goto("/fm/coverage", { referer: "" });
  await expect(page.getByRole("link", { name: "Back to FM" })).toHaveAttribute("href", "/fm");
  const from = "/fm?context=return#filters";
  await page.goto(`/fm/coverage?returnTo=${encodeURIComponent(from)}`);
  await expect(back).toHaveAttribute("href", from);
});
