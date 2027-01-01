import { expect, test } from "@playwright/test";

test("System Status follows an active session and the real inventory together without retuning", async ({ page, request, baseURL }) => {
  const sessions = "/api/radio/sessions";
  const status = "/api/runtime/status";
  const get = async (endpoint: string) => {
    const response = await request.get(endpoint);
    expect(response.ok()).toBe(true);
    expect(response.headers()["cache-control"]).toContain("no-store");
    return response.json();
  };
  expect((await get(status)).simulator).toBe(true);
  expect((await get(sessions)).sessions).toEqual([]);
  const response = await request.post(sessions, { data: { kind: "fm", module: "fm",
    controls: { lna: 24, vga: 20, audioGain: 1 }, station: { id: "live-status-test", name: "Private label", freqMhz: 99.9 } } });
  expect(response.status()).toBe(201);
  const original = await response.json();
  const writes: string[] = [];
  try {
    await page.route("**/*", route => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
    page.on("request", req => { if (req.method() !== "GET") writes.push(req.method()); });
    const samples = new Set<number>();
    page.on("response", async res => {
      if (new URL(res.url()).pathname === status && res.ok()) samples.add((await res.json()).sampledAt);
    });
    await page.goto("/runtime");
    await expect(page.getByRole("heading", { name: "System Status" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Capture storage" })).toBeVisible();
    await expect(page.getByRole("spinbutton", { name: "Low-space threshold (GiB)" })).toBeVisible();
    const receiver = page.getByRole("region", { name: "Receiver", exact: true });
    await expect(receiver).toContainText(/99\.9[0]* MHz/);
    await expect.poll(() => samples.size, { timeout: 11_000 }).toBeGreaterThan(1);
    const sample = await get(status);
    expect(sample.sessions[0].freqHz).toBe(99_900_000);
    expect(sample.clients).toBeGreaterThan(0);
    expect(JSON.stringify(sample)).not.toContain("Private label");
    await page.getByRole("button", { name: "Refresh storage" }).click();
    await page.getByRole("button", { name: "Refresh diagnostics" }).click();
    await expect(page.getByText("API token: off", { exact: true })).toBeVisible();
    await expect(page.locator("#usb-link").getByRole("button", { name: "Run RX throughput test" })).toBeDisabled();
    expect((await get(sessions)).sessions[0]).toMatchObject({ id: original.id, streamId: original.streamId, audioAvailable: true });
    expect(writes).toEqual([]);
  } finally {
    await page.close();
    await request.delete(`${sessions}/${original.id}`);
  }
  await expect.poll(async () => (await get(status)).sessions).toEqual([]);
});

test("refused activity clear explains how to preserve recordings and keeps the log visible", async ({ page, baseURL }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
  await page.route("**/api/activity-events?**", route => route.request().method() === "DELETE"
    ? route.fulfill({ status: 409, json: { message: "Recordings protected. Review in System Status." } })
    : route.fulfill({ json: { events: [{ id: "log-1", module: "pmr", mode: "manual", label: "Fixture contact", freqMhz: 446.1,
      rms: 0.1, time: "12:45", occurredAt: "2026-01-03T11:45:00Z", captureStatus: "none" }] } }));
  await page.addInitScript(() => {
    localStorage.setItem("hackrf-webui.location.v2", JSON.stringify({
      version: 2, configured: true, sourceMode: "catalog", gpsdFallbackMode: "catalog",
      catalogScope: { regionId: "europe", regionName: "Europe", countryId: "spain", countryCode: "ES",
        countryName: "Spain", cityId: "es-bilbao", cityName: "Bilbao", latitude: 43.26, longitude: -2.93 },
      mapPin: null, updatedAt: new Date().toISOString(),
    }));
  });
  await page.goto("/pmr");
  await expect(page.getByText("Fixture contact")).toBeVisible();
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  const prompt = page.getByRole("alertdialog");
  await prompt.getByRole("button", { name: "Delete Activity" }).click();
  await expect(prompt.getByRole("alert")).toContainText("System Status");
  await prompt.getByRole("button", { name: "Keep Log" }).click();
  await expect(page.getByText("Fixture contact")).toBeVisible();
  expect(errors).toEqual([]);
});
