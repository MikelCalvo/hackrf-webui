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

test("FM finds stations by frequency using either decimal separator", async ({ page }) => {
  await page.goto("/fm");
  const search = page.getByLabel("Search loaded stations");
  const list = page.locator("main");
  await expect(list).toContainText("Euskadi Irratia");
  for (const input of ["88,9", "88.9 MHz", "Euskadi Irratia"]) {
    await search.fill(input);
    await expect(list).not.toContainText("Radio Nervion");
    await expect(list).toContainText("Euskadi Irratia");
  }
});

for (const [module, frequency, hz] of [
  ["fm", "99,9", 99_900_000], ["airband", "121,500", 121_500_000], ["maritime", "156,800", 156_800_000],
] as const) {
  test(`${module} tunes the full decimal frequency, not just its integer part`, async ({ page, request }) => {
    const hardware = async () => (await request.get("/api/hardware")).json();
    expect((await hardware()).product).toBe("HackRF Simulator");
    await page.goto(`/${module}`);
    try {
      if (module === "fm") {
        await page.getByRole("button", { name: /add preset/i }).click();
        await page.getByPlaceholder(/Freq MHz/).fill(frequency);
        await page.getByRole("button", { name: "Tune FM frequency", exact: true }).click();
      } else {
        await page.getByLabel(/manual frequency/i).fill(frequency);
        await page.getByRole("button", { name: /Tune$/i }).click();
      }
      await expect.poll(async () => (await hardware()).activeStream?.freqHz).toBe(hz);
    } finally {
      const { sessions } = await (await request.get("/api/radio/sessions")).json();
      for (const session of sessions) {
        if (session.module === module) await request.delete(`/api/radio/sessions/${session.id}`);
      }
    }
  });
}

test("invalid trailing text in a manual FM frequency does not start a stream", async ({ request }) => {
  const response = await request.patch("/api/stream?freqMHz=99.9junk");
  expect(response.status()).toBe(400);
  expect((await response.json()).error).toMatch(/freqMHz/);
});
