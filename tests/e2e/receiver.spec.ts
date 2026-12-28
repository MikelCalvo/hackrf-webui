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
const fm = {
  kind: "fm", module: "fm", controls: { lna: 24, vga: 20, audioGain: 1 },
  station: { id: "test", name: "Test radio", freqMhz: 99.9 },
};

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

test("RX keeps exact PMR frequency, audio, mute and stop across routes", async ({ page, request }) => {
  await page.goto("/pmr");
  const play = page.getByText("CH1", { exact: true }).first().locator("..").getByRole("button");
  await play.focus();
  await expect(play).toHaveCSS("opacity", "1");
  await play.press("Enter");
  const bar = page.getByRole("region", { name: "Active receiver" });
  await expect(bar).toContainText("446.00625 MHz");
  await expect(bar).toContainText("CH1");
  await bar.getByRole("button", { name: "Mute receiver", exact: true }).click();
  await page.locator('nav a[href="/settings"]').click();
  await expect(page).toHaveURL(/settings$/);
  await expect(bar).toContainText("446.00625 MHz");
  await expect(page.locator("audio[src*='/audio']")).toHaveJSProperty("muted", true);
  await expect(bar.getByRole("link")).toHaveAttribute("href", "/pmr");
  await bar.getByRole("button", { name: "Stop receiver" }).click();
  await expect(bar).toHaveCount(0);
  expect((await (await request.get(endpoint)).json()).sessions).toEqual([]);
});

test("switch requires confirmation, cancel preserves session and stale acceptance cannot replace a new owner", async ({ page, request }) => {
  const start = () => request.post(endpoint, { data: fm });
  const current = async () => (await (await request.get(endpoint)).json()).sessions[0];
  const original = await (await start()).json();
  expect(original.module).toBe("fm");
  await page.goto("/pmr");
  const play = page.getByText("CH1", { exact: true }).first().locator("..").getByRole("button");
  const dialog = page.getByRole("dialog", { name: "Switch receiver?" });
  await play.click();
  await expect(dialog).toContainText("FM");
  await dialog.getByText("Cancel").click();
  expect((await current()).id).toBe(original.id);
  await play.click();
  await expect(dialog).toBeVisible();
  await request.delete(`${endpoint}/${original.id}`);
  const replacement = await (await start()).json();
  await dialog.getByText("Switch to PMR").click();
  await expect(page.getByText(/Receiver changed/).first()).toBeVisible();
  expect((await current()).id).toBe(replacement.id);
  await play.click();
  await dialog.getByText("Switch to PMR").click();
  await expect.poll(async () => (await current())?.module).toBe("pmr");
  const conflict = await start();
  expect(conflict.status()).toBe(409);
  expect((await current()).module).toBe("pmr");
});

test("returning to a running receiver does not retune it or change its controls", async ({ page, request }) => {
  const data = {
    kind: "narrowband", module: "pmr", mode: "manual", controls: { lna: 16, vga: 12, audioGain: 2 },
    bandId: "pmr446", channels: [{ id: "pmr446-1", bandId: "pmr446", number: 1, label: "CH1", freqMhz: 446.00625 }],
    manualChannelId: "pmr446-1", squelch: 0.02, dwellTime: 4, holdTime: 3, location: null,
  };
  const start = await request.post(endpoint, { data });
  await expect(start).toBeOK();
  const { id } = await start.json();
  const changes: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes(endpoint) && req.method() !== "GET") changes.push(req.method());
  });
  await page.goto("/pmr");
  await expect(page.getByText("CH1", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop CH1", exact: true })).toBeVisible();
  const [active] = (await (await request.get(endpoint)).json()).sessions;
  expect(changes).toEqual([]);
  expect(active).toMatchObject({ id, controls: data.controls, squelch: data.squelch, recording: false });
});

test("FM retunes in place and the player survives navigation", async ({ page, request }) => {
  await page.goto("/fm");
  await page.getByRole("button", { name: /add preset/i }).click();
  const tune = page.getByLabel("Tune FM frequency");
  const bar = page.getByRole("region", { name: "Active receiver" });
  const player = bar.locator("audio");
  let first = "";
  for (const freq of ["99.9", "100.5", "99.9"]) {
    await page.getByLabel("FM preset frequency").fill(freq);
    await tune.click();
    await expect(bar).toContainText(`${freq} MHz`);
    const [active] = (await (await request.get(endpoint)).json()).sessions;
    if (!first) first = active.id;
    expect(active.id).toBe(first);
    await expect.poll(async () => (await (await request.get("/api/hardware")).json()).activeStream?.freqHz)
      .toBe(Number(freq) * 1_000_000);
    // Let replay mount before the next change. Counting only audio[src] misses
    // detached sources that have left stale audio elements in the receiver.
    await expect(bar.getByRole("group", { name: "FM replay" })).toBeVisible();
    await expect(player).toHaveCount(1);
    await expect.poll(() => player.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(0.1);
  }
  const url = await player.getAttribute("src");
  await page.locator('nav a[href="/sigint"]').click();
  await expect(page).toHaveURL(/sigint$/);
  await expect(player).toHaveAttribute("src", url!);
  await bar.getByRole("button", { name: "Stop receiver" }).click();
  await expect(bar).toHaveCount(0);
});
