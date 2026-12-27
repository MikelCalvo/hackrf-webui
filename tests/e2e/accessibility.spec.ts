import { expect, test } from "@playwright/test";

test.describe("Accessible names", () => {
  test("first-run location dialog exposes a named dialog and a named search field", async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.removeItem("hackrf-webui.location.v2");
    });

    await page.goto("/fm");

    const dialog = page.getByRole("dialog", { name: "Configure operating location" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute("aria-modal", "true");
    await expect(dialog.getByRole("textbox", { name: "Search catalog scope" })).toBeVisible();
  });

  test("Settings default module select has an accessible name", async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("hackrf-webui.location.v2", JSON.stringify({
        version: 2,
        configured: true,
        sourceMode: "catalog",
        gpsdFallbackMode: "catalog",
        catalogScope: {
          regionId: null,
          regionName: null,
          countryId: null,
          countryCode: null,
          countryName: null,
          cityId: null,
          cityName: null,
          latitude: null,
          longitude: null,
        },
        mapPin: null,
        updatedAt: "2026-08-12T00:00:00.000Z",
      }));
    });

    await page.goto("/settings");
    await expect(page.getByRole("combobox", { name: "Default module" })).toBeVisible();
  });
});
