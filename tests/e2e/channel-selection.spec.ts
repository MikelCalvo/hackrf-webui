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

for (const band of ["airband", "maritime"]) {
  test(`${band} tunes the chosen row rather than the first channel`, async ({ page, request }) => {
    await page.goto(`/${band}`);
    const row = page.locator("main div.group").nth(1);
    const freq = Number.parseFloat(await row.locator("span").first().innerText());
    expect(freq).toBeGreaterThan(100);
    await row.getByRole("button").first().click();
    await expect.poll(async () => (await (await request.get("/api/hardware")).json()).activeStream?.freqHz)
      .toBe(Math.round(freq * 1_000_000));
  });
}

test("other views do not overwrite saved FM presets", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("hackrf-webui.custom-stations.v1", '[{"id":"mine"}]'));
  await page.goto("/settings");
  await expect(page.getByText("HackRF Simulator").first()).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("hackrf-webui.custom-stations.v1"))).toContain("mine");
});
