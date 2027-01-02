import { createServer, type ServerResponse } from "node:http";
import { expect, test as base, type Page } from "@playwright/test";
import type { FmHistory } from "../../src/lib/fm-survey";
import type { FmSessionSnapshot, RadioSessionFmStation } from "../../src/lib/radio-session";
import type { FavoriteStation, LibraryOperation, StationLibrary } from "../../src/lib/station-library";

const site = { key: "city:es-bilbao", label: "Bilbao, ES" };
const sessions = "/api/radio/sessions";
const id = "fm-hybrid-fixture";
const events = `${sessions}/${id}/events`;
const catalogStation = { id: "es-bilbao-radio-nervion-88", name: "Radio Nervion", freqMhz: 88 };
const history: FmHistory = { simulated: true, scans: [], stations: [
  { freqHz: 88_000_000, firstAt: 1_700_000_000_000, lastAt: 1_700_000_007_000, bestSnrDb: 23.5, identities: [
    { pi: "E124", names: ["OLDNAME", "ALIAS"], firstAt: 1_700_000_000_000, lastAt: 1_700_000_007_000, alternativeFrequenciesHz: [93_900_000] },
    { pi: "F135", names: ["COCHAN"], firstAt: 1_700_000_001_000, lastAt: 1_700_000_002_000, alternativeFrequenciesHz: [] },
  ] },
  { freqHz: 87_550_000, firstAt: 1_700_000_000_000, lastAt: 1_700_000_006_000, bestSnrDb: 10, identities: [] },
] };
const list = (page: Page) => page.getByLabel("FM stations", { exact: true });
const filter = (page: Page) => page.getByLabel("Reception filter");
const preset = (page: Page) => list(page).locator(`[data-station-id='${catalogStation.id}']`);
const discovered = (page: Page) => list(page).getByRole("button", { name: "Select FM 87.55", exact: true });
const detailsHistory = (page: Page) => page.getByRole("region", { name: "Reception history" });
const detailsLive = (page: Page) => page.getByRole("region", { name: "Current RDS" });

async function fixture(page: Page, baseURL: string) {
  const now = new Date().toISOString();
  let snapshot: FmSessionSnapshot = { kind: "fm", module: "fm", id, site, state: "active", startedAt: now, updatedAt: now,
    controls: { lna: 24, vga: 20, audioGain: 1 }, activeStation: catalogStation, pendingStation: null, streamId: "fixture-stream",
    rds: null, telemetry: null, spectrum: null, audioAvailable: false, lastError: null, message: "Listening" };
  const library: StationLibrary = { folders: [], recents: [], favorites: [
    { module: "fm", label: "Outside catalog favorite", freqHz: 87_530_000, sourceId: "dial:87530000", bandId: null, channelNumber: null, folderId: null, color: "none", notes: "" },
  ] };
  const reads: string[] = [];
  const tunes: RadioSessionFmStation[] = [];
  const changes: LibraryOperation[] = [];
  const unexpected: string[] = [];
  const clients = new Set<ServerResponse>();
  let historyStatus = 200;
  let wantsHistory = true;
  const frame = () => `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
  const publish = (patch: Partial<FmSessionSnapshot>) => {
    snapshot = { ...snapshot, updatedAt: new Date().toISOString(), ...patch };
    for (const client of clients) client.write(frame());
  };
  const server = createServer((req, res) => {
    if (req.url !== events || req.method !== "GET") { res.writeHead(404).end(); return; }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "Access-Control-Allow-Origin": baseURL });
    res.write(frame());
    clients.add(res);
    res.on("close", () => clients.delete(res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const originSse = `http://127.0.0.1:${address.port}`;
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  };
  try {
    await page.route(/^https?:\/\//, async (route) => {
      const { origin, pathname, searchParams } = new URL(route.request().url());
      const method = route.request().method();
      if (origin === originSse && pathname === events && method === "GET") return route.continue();
      if (origin !== baseURL) return route.abort();
      if (!pathname.startsWith("/api/")) return route.continue();
      if (method === "GET" && pathname === "/api/fm/history") {
        reads.push(searchParams.get("site") ?? "");
        if (historyStatus !== 200) return route.fulfill({ status: historyStatus });
        return route.fulfill({ json: wantsHistory && searchParams.get("site") === site.key ? history : { stations: [], scans: [], simulated: true } });
      }
      if (method === "GET" && pathname === sessions) return route.fulfill({ json: { sessions: [snapshot] } });
      if (method === "GET" && pathname === events) return route.fulfill({ status: 307, headers: { Location: originSse + events } });
      if ((method === "POST" && pathname === sessions) || (method === "PATCH" && pathname === `${sessions}/${id}`)) {
        const body = route.request().postDataJSON();
        if (body.station) tunes.push(body.station);
        publish({ activeStation: body.station ?? snapshot.activeStation, rds: null });
        return route.fulfill({ json: snapshot });
      }
      if (pathname === "/api/library") {
        if (method === "POST") {
          const change: LibraryOperation = route.request().postDataJSON();
          changes.push(change);
          if (change.op === "add") library.favorites.push({ ...change.station, folderId: null, notes: "", color: "none" } satisfies FavoriteStation);
        }
        return route.fulfill({ json: library });
      }
      if (method === "GET" && pathname === "/api/hardware") return route.fulfill({ json: { state: "ready", available: true, product: "Fixture receiver", activeStream: null } });
      if (method === "GET" && pathname === "/api/runtime/diagnostics") return route.fulfill({ json: { warnings: [], services: { ais: { state: "idle" }, adsb: { state: "idle" } } } });
      if (method === "GET" && ["/api/settings", "/api/activity-summary", "/api/command-palette", "/api/spectrum"].includes(pathname)) return route.fulfill({ status: 503 });
      unexpected.push(`${method} ${pathname}`);
      return route.fulfill({ status: 404 });
    });
    await page.addInitScript(() => {
      localStorage.setItem("hackrf-webui.location.v2", JSON.stringify({
        version: 2, configured: true, sourceMode: "catalog", gpsdFallbackMode: "catalog",
        catalogScope: { regionId: "europe", regionName: "Europe", countryId: "spain", countryCode: "ES",
          countryName: "Spain", cityId: "es-bilbao", cityName: "Bilbao", latitude: 43.26, longitude: -2.93 },
        mapPin: null, updatedAt: new Date().toISOString(),
      }));
    });
  } catch (error) { await close(); throw error; }
  return { clients, publish, reads, changes, tunes, unexpected, close,
    emptyHistory: () => { wantsHistory = false; }, failHistory: () => { historyStatus = 503; } };
}

const test = base.extend<{ feed: Awaited<ReturnType<typeof fixture>> }>({
  feed: async ({ page, baseURL }, run) => {
    const feed = await fixture(page, baseURL!);
    try { await run(feed); } finally { await feed.close(); }
    expect(feed.unexpected).toEqual([]);
  },
});

test("keeps catalog labels and distinguishes live RDS from per-PI reception history", async ({ page, feed }) => {
  await page.goto("/fm");
  await expect(preset(page)).toContainText("Radio Nervion");
  await expect(preset(page)).toContainText("Possible mismatch");
  await expect.poll(() => feed.reads[0]).toBe(site.key);
  const select = preset(page).getByRole("button", { name: "Select Radio Nervion" });
  await select.focus();
  await select.press("Enter");
  await expect(detailsHistory(page)).toContainText("Simulated");
  await expect(detailsHistory(page)).toContainText("23.5 dB");
  await expect(detailsHistory(page).getByRole("group", { name: "PI E124" })).toContainText("93.9 MHz");
  await expect(detailsHistory(page).getByRole("group", { name: "PI F135" })).toContainText("COCHAN");
  await expect(detailsHistory(page).getByRole("group", { name: "PI F135" })).not.toContainText("OLDNAME");
  await expect(detailsHistory(page).locator("time").first()).toHaveAttribute("datetime", "2023-11-14T22:13:20.000Z");
  await expect.poll(() => feed.clients.size).toBeGreaterThan(0);
  feed.publish({ rds: { freqHz: 88_000_000, updatedAt: new Date().toISOString(), pi: "A321", ps: "ONAIR", pty: 0,
    ptyLabel: "None", artist: null, title: null, radioText: "Unstored text", alternativeFrequenciesHz: [102_400_000] } });
  await expect(detailsLive(page)).toContainText("ONAIR");
  await expect(detailsLive(page)).toContainText("102.4 MHz");
  await expect(detailsHistory(page)).not.toContainText("ONAIR");
  await expect(list(page)).not.toContainText("ONAIR");
  await discovered(page).click();
  await expect(detailsLive(page)).toHaveCount(0);
  expect(feed.tunes).toEqual([]);
});

test("filters, tunes and saves discoveries alongside outside-catalog favorites", async ({ page, feed }) => {
  await page.goto("/fm");
  await expect(preset(page)).toContainText("Received");
  await expect(discovered(page)).toBeVisible();
  await filter(page).selectOption("received");
  await expect(list(page).locator("[data-station-id]")).toHaveCount(2);
  await filter(page).selectOption("rds");
  await expect(list(page).locator("[data-station-id]")).toHaveCount(1);
  await expect(preset(page)).toContainText("Radio Nervion");
  await filter(page).selectOption("discovered");
  await expect(discovered(page)).toHaveCount(1);
  await list(page).getByRole("button", { name: "Listen to FM 87.55" }).click();
  await expect.poll(() => feed.tunes.map(({ name, freqMhz }) => [name, freqMhz])).toEqual([["FM 87.55", 87.55]]);
  await page.getByRole("button", { name: "Add FM 87.55 to favorites", exact: true }).click();
  await expect.poll(() => feed.changes.map((change) => change.op === "add" && change.station.freqHz)).toEqual([87_550_000]);
  await filter(page).selectOption("favorites");
  await expect(list(page)).toContainText("Outside catalog favorite");
  await expect(discovered(page).locator("..")).toContainText("Favorite");
  await expect(list(page).locator("[data-station-id]")).toHaveCount(2);
});

test("keeps live reception in place while the SNR estimate comes and goes", async ({ page, feed }) => {
  // Native WFM frame shape: 128 bins over 2 MHz. 0.5 is the background, so a
  // channel at 0.5 is a weak station with nothing to estimate.
  const frame = (channel: number): Partial<FmSessionSnapshot> => {
    const updatedAt = new Date().toISOString();
    return { updatedAt, spectrum: { updatedAt, centerFreqHz: 88_000_000, spanHz: 2_000_000, peakIndex: 64,
      bins: Array.from({ length: 128 }, (_, bin) => Math.abs(bin - 64) * 15_625 <= 90_000 ? channel : 0.5) } };
  };
  const snr = detailsLive(page).locator("dl > div").filter({ hasText: "Current est. SNR" }).locator("dd");
  const watch = (ms: number) => page.evaluate((duration) => new Promise<{ missing: number; tops: number[]; values: string[] }>((resolve) => {
    const tops = new Set<number>();
    const values = new Set<string>();
    const started = performance.now();
    let missing = 0;
    const step = () => {
      const live = document.querySelector("section[aria-label='Current RDS']");
      const history = document.querySelector("section[aria-label='Reception history']");
      if (live) values.add(/\d/.test(live.querySelector("dl > div:last-child dd")?.textContent ?? "") ? "estimate" : "dash");
      else missing++;
      if (history) tops.add(Math.round(history.getBoundingClientRect().top));
      if (performance.now() - started < duration) requestAnimationFrame(step);
      else resolve({ missing, tops: [...tops], values: [...values].sort() });
    };
    step();
  }), ms);
  await page.goto("/fm");
  await preset(page).getByRole("button", { name: "Select Radio Nervion" }).click();
  await expect.poll(() => feed.clients.size).toBeGreaterThan(0);
  let sent = 0;
  const timer = setInterval(() => feed.publish(frame(sent++ % 2 ? 0.5 : 0.75)), 250);
  try {
    await expect(snr).toHaveText(/^\d+\.\d dB$/);
    expect(await watch(2500)).toEqual({ missing: 0, tops: [expect.any(Number)], values: ["dash", "estimate"] });
  } finally { clearInterval(timer); }
  // The reading expires without new frames. The station is still tuned.
  await expect(snr).toHaveText("—", { timeout: 4000 });
  await discovered(page).click();
  await expect(detailsLive(page)).toHaveCount(0);
});

test("explains an empty reception history", async ({ page, feed }) => {
  await page.goto("/fm");
  await expect.poll(() => feed.reads.includes(site.key)).toBe(true);
  await list(page).getByRole("button", { name: "Select Euskadi Irratia", exact: true }).click();
  await expect(detailsHistory(page)).toContainText("No reception saved at this frequency.");
  await expect(detailsHistory(page)).toContainText("est. SNR of at least 8 dB");
  await preset(page).getByRole("button", { name: "Select Radio Nervion" }).click();
  await expect(detailsHistory(page)).toContainText("23.5 dB");
  await expect(detailsHistory(page)).not.toContainText("No reception saved");
  // A saved frequency with no station at this site never links to history.
  await filter(page).selectOption("favorites");
  await list(page).getByRole("button", { name: "Select Outside catalog favorite", exact: true }).click();
  await expect(detailsHistory(page)).toContainText("No reception history linked to this entry.");
  await expect(detailsHistory(page)).not.toContainText("est. SNR");
});

test("a preset with no city cannot hide a local discovery", async ({ page, feed }) => {
  await page.goto("/fm");
  await expect(discovered(page)).toBeVisible();
  await page.getByRole("button", { name: /add preset/i }).click();
  await page.getByPlaceholder("Name", { exact: true }).fill("Travel preset");
  await page.getByLabel("FM preset frequency").fill("87.55");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("hackrf-webui.custom-stations.v1"))).toContain("Travel preset");
  await filter(page).selectOption("received");
  await expect(discovered(page)).toBeVisible();
  await filter(page).selectOption("discovered");
  await expect(discovered(page)).toHaveCount(1);
  await discovered(page).click();
  await expect(detailsHistory(page)).toContainText("10 dB");
  expect(feed.tunes).toEqual([]);
});

test("does not present a frequency as a discovery before the local catalog loads", async ({ page, feed }) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let shardRequested = false;
  await page.route("**/catalog/countries/spain.json", async (route) => {
    shardRequested = true;
    await pending;
    await route.continue();
  });
  try {
    await page.goto("/fm");
    await expect.poll(() => shardRequested).toBe(true);
    await expect.poll(() => feed.reads.includes(site.key)).toBe(true);
    await filter(page).selectOption("discovered");
    await expect(page.getByText("Loading Spain catalog shard...", { exact: true })).toBeVisible();
    await expect(list(page).getByRole("button", { name: "Select FM 88", exact: true })).toHaveCount(0);
  } finally { release(); }
  await expect(discovered(page)).toBeVisible();
  await expect(list(page).getByRole("button", { name: "Select FM 88", exact: true })).toHaveCount(0);
});

test("reports history unavailable without hiding the catalog or implying no reception", async ({ page, feed }) => {
  feed.failHistory();
  await page.goto("/fm");
  await expect(preset(page)).toContainText("Radio Nervion");
  await filter(page).selectOption("rds");
  await expect(page.getByText("Reception history unavailable", { exact: true }).first()).toBeVisible();
  await filter(page).selectOption("all");
  await expect(preset(page)).toContainText("Radio Nervion");
});

test("history keeps the station slot usable at 320 px", async ({ page, feed }, info) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/fm");
  await expect(discovered(page)).toBeInViewport();
  const metrics = () => list(page).evaluate((el) => ({ top: el.getBoundingClientRect().top, height: el.clientHeight,
    action: el.querySelector("[data-station-id]")!.getBoundingClientRect().height, width: document.documentElement.scrollWidth }));
  const withHistory = await metrics();
  expect(withHistory.height).toBeGreaterThanOrEqual(108);
  expect(withHistory.width).toBeLessThanOrEqual(320);
  await page.screenshot({ path: info.outputPath("mobile-list.png") });
  await page.getByRole("button", { name: "Show Filters" }).click();
  await filter(page).selectOption("discovered");
  await page.keyboard.press("Escape");
  await discovered(page).click();
  await page.getByRole("button", { name: "Show Station details" }).click();
  await expect(detailsHistory(page)).toContainText("10 dB");
  await page.screenshot({ path: info.outputPath("mobile-history.png") });
  feed.emptyHistory();
  await page.reload();
  await expect(preset(page)).toBeVisible();
  expect(await metrics()).toEqual(withHistory);
});
