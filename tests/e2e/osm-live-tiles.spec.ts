import { expect, test } from "@playwright/test";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

test.describe("Live OpenStreetMap fallback", () => {
  test("remote tile requests identify the app origin as required by the OSM tile policy", async ({ page }) => {
    const referers: Array<string | undefined> = [];
    await page.route("https://tile.openstreetmap.org/**", async (route) => {
      referers.push(route.request().headers().referer);
      await route.fulfill({ status: 200, contentType: "image/png", body: PNG_1X1 });
    });

    await page.goto("/ais");
    await expect(page.getByText("Maritime Picture")).toBeVisible();
    await expect.poll(() => referers.length, { timeout: 15_000 }).toBeGreaterThan(0);

    const origin = new URL(page.url()).origin;
    for (const referer of referers) {
      expect(referer, "OSM blocks tile requests without a Referer").toBe(`${origin}/`);
    }
  });
});
