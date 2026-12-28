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

for (const [width, height] of [[390, 844], [768, 1024], [1024, 600], [1366, 680], [1920, 887]]) {
  test(`radio navigation and location stay usable at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/pmr");
    const nav = page.getByRole("navigation", { name: "Radio modules" });
    await expect(page.getByText("CH1", { exact: true }).first()).toBeVisible();
    const location = page.getByTitle("Edit global operating location");
    const settings = nav.getByRole("link", { name: "Settings" });
    for (const control of [location, nav, settings, page.getByTitle("Refresh hardware status")]) {
      await expect(control).toBeInViewport({ ratio: 0.99 });
    }
    await expect(nav.locator('a[href="/pmr"]')).toHaveAttribute("aria-current", "page");
    if (width < 640) {
      expect((await nav.boundingBox())!.y).toBeGreaterThan(height - 85);
      expect((await location.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    }
    await settings.click();
    await expect(page).toHaveURL(/settings$/);
    await nav.locator('a[href="/airband"]').click();
    await expect(page).toHaveURL(/airband$/);
    await expect(nav.locator('a[href="/airband"]')).toBeInViewport({ ratio: 0.99 });
    expect(await page.evaluate(() => getComputedStyle(document.body, "::before").animationDuration)).not.toBe("18s");
  });
}
