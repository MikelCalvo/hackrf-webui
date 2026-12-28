import { execFileSync } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { expect, test as base, type Page, type Route } from "@playwright/test";
import type { FmHistory, FmObservation, FmScan } from "../../src/lib/fm-survey";
import type { FmSessionSnapshot, UpdateFmSessionRequest } from "../../src/lib/radio-session";
import type { StationLibrary, LibraryOperation } from "../../src/lib/station-library";

const sessions = "/api/radio/sessions";
const id = "fm-scan-fixture";
const events = `${sessions}/${id}/events`;
const historyPath = "/api/fm/history";
const site = { key: "city:es-bilbao", label: "Bilbao, ES" };
const station = { id: "dial:99900000", name: "Fixture origin", freqMhz: 99.9 };
const addedHz = 106_300_000;
const time = Date.UTC(2026, 10, 4, 10);
const reading = (freqHz: number, snrDb: number, pi: string | null, ps: string | null = null): FmObservation => ({
  freqHz, at: time, snrDb, pi, ps, alternativeFrequenciesHz: pi ? [90_100_000] : [],
});
const scan = (id: string, minutes: number, results: FmObservation[], status: FmScan["status"] = "complete"): FmScan => ({
  id, site, startedAt: time + minutes * 60_000, endedAt: time + (minutes + 1) * 60_000, status, results,
});
const old = scan("old", 0, [reading(88_000_000, 20, "1234", "BEFORE"), reading(91_900_000, 12, null)]);
const recent = scan("recent", 5, [reading(addedHz, 18, null), reading(88_000_000, 24.5, "4321", "AIR ONE")]);
const partial = scan("partial", 7, [reading(89_900_000, 11, null)], "cancelled");
const oldest = scan("oldest", -3, [reading(88_000_000, 30, "4321", "AIR ONE")]);
const empty: FmHistory = { simulated: true, scans: [], stations: [] };
const populated: FmHistory = { ...empty, scans: [partial, recent, old, oldest] };
const launcher = (page: Page) => page.getByRole("button", { name: "FM band explorer", exact: true });
const explorer = (page: Page) => page.getByRole("dialog", { name: "FM band explorer" });
const receiver = (page: Page) => page.getByRole("region", { name: "Active receiver" });
const progress = (page: Page) => explorer(page).getByRole("progressbar", { name: "Survey progress" });

async function installFixture(page: Page, baseURL: string) {
  const active: FmSessionSnapshot = {
    id, kind: "fm", module: "fm", state: "active", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    controls: { lna: 24, vga: 20, audioGain: 1 }, activeStation: station, pendingStation: null, streamId: "fixture-stream",
    telemetry: null, spectrum: null, audioAvailable: false, lastError: null, message: "Listening", site, rds: null,
  };
  let snapshot: FmSessionSnapshot | null = active;
  let revision = Date.now();
  let connections = 0;
  let history = populated;
  let historyFailure = false;
  let blockedHistory: { key: string; gate: Promise<void>; settle: () => void } | undefined;
  let audio: Buffer | undefined;
  let audioReads = 0;
  const clients = new Set<ServerResponse>();
  const historyReads: string[] = [];
  const patches: UpdateFmSessionRequest[] = [];
  const libraryEdits: LibraryOperation[] = [];
  const unexpected: string[] = [];
  let library: StationLibrary = { folders: [], favorites: [], recents: [] };
  const frame = () => `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
  const server = createServer((request, response) => {
    if (request.url !== events || request.method !== "GET") { response.writeHead(404).end(); return; }
    connections++;
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "Access-Control-Allow-Origin": baseURL });
    response.write("retry: 50\n\n");
    clients.add(response);
    response.on("close", () => clients.delete(response));
    if (snapshot) response.write(frame());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const sseOrigin = `http://127.0.0.1:${address.port}`;
  function update(patch: Partial<FmSessionSnapshot>) {
    revision = Math.max(Date.now(), revision + 1);
    snapshot = { ...(snapshot ?? active), updatedAt: new Date(revision).toISOString(), ...patch };
    for (const client of clients) client.write(frame());
  }
  async function sendHistory(route: Route, key: string) {
    const body = key === site.key ? history : empty;
    const failure = historyFailure;
    historyReads.push(key);
    const blocked = blockedHistory?.key === key ? blockedHistory : undefined;
    if (blocked) await blocked.gate;
    try {
      await route.fulfill(failure ? { status: 503 } : { json: body });
    } catch (error) {
      // A deliberately delayed request may be aborted when the site changes.
      if (!blocked) throw error;
    } finally { blocked?.settle(); }
  }
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  };
  try {
    await page.route(/^https?:\/\//, async (route) => {
      const { origin, pathname, searchParams } = new URL(route.request().url());
      const method = route.request().method();
      if (origin === sseOrigin && pathname === events && method === "GET") return route.continue();
      if (origin !== baseURL) return route.abort();
      if (!pathname.startsWith("/api/")) return route.continue();
      if (pathname === historyPath && method === "GET") return sendHistory(route, searchParams.get("site") ?? "");
      if (pathname === sessions && method === "GET") return route.fulfill({ json: { sessions: snapshot ? [snapshot] : [] } });
      if (pathname === events && method === "GET") return route.fulfill({ status: 307, headers: { Location: sseOrigin + events } });
      if (pathname === `${sessions}/${id}/audio` && method === "GET" && audio) {
        audioReads++;
        return route.fulfill({ contentType: "audio/mpeg", body: audio });
      }
      if (pathname === `${sessions}/${id}` && method === "PATCH") {
        const body = route.request().postDataJSON() as UpdateFmSessionRequest;
        patches.push(body);
        if (body.scan === "start") {
          update({ scanMessage: "", scan: { id: partial.id, stage: "sweep", index: 1, total: 15, found: 0,
            freqHz: 88_000_000, originHz: 99_900_000, cancelling: false } });
        } else if (body.scan === "cancel" && snapshot?.scan) {
          update({ scan: { ...snapshot.scan, stage: "restore", index: 1, total: 1, cancelling: true } });
        } else if (body.station) {
          update({ activeStation: body.station, pendingStation: null, streamId: "tuned-stream", audioAvailable: !!audio });
        }
        return route.fulfill({ json: snapshot });
      }
      if (pathname === "/api/library") {
        if (method === "GET") return route.fulfill({ json: library });
        if (method === "POST") {
          const edit = route.request().postDataJSON() as LibraryOperation;
          libraryEdits.push(edit);
          if (edit.op === "add") library = { ...library, favorites: [{ ...edit.station, folderId: null, notes: "", color: "none" }] };
          return route.fulfill({ json: library });
        }
      }
      if (method === "GET") {
        if (pathname === "/api/hardware") return route.fulfill({ json: { state: "ready", available: true, product: "Fixture receiver", activeStream: null } });
        if (pathname === "/api/runtime/diagnostics") return route.fulfill({ json: { warnings: [], services: { ais: { state: "idle" }, adsb: { state: "idle" } } } });
        if (["/api/settings", "/api/activity-summary", "/api/command-palette", "/api/spectrum", "/api/activity-events"].includes(pathname)) return route.fulfill({ status: 503 });
      }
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
  return {
    update, historyReads, patches, libraryEdits, close, unexpected,
    get connections() { return connections; },
    get audioReads() { return audioReads; },
    setHistory(next: FmHistory) { history = next; },
    failHistory(fail: boolean) { historyFailure = fail; },
    holdHistory(key: string) {
      let release!: () => void;
      let settle!: () => void;
      const settled = new Promise<void>((resolve) => { settle = resolve; });
      blockedHistory = { key, settle, gate: new Promise<void>((resolve) => { release = resolve; }) };
      return () => { release(); blockedHistory = undefined; return settled; };
    },
    enableAudio() {
      audio = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono",
        "-t", "8", "-b:a", "64k", "-f", "mp3", "pipe:1"]);
    },
  };
}

const test = base.extend<{ feed: Awaited<ReturnType<typeof installFixture>> }>({
  feed: async ({ page, baseURL }, run) => {
    const feed = await installFixture(page, baseURL!);
    try { await run(feed); } finally { await feed.close(); }
    expect(feed.unexpected).toEqual([]);
  },
});

async function open(page: Page) {
  await expect(launcher(page)).toBeVisible();
  await launcher(page).click();
  await expect(explorer(page)).toBeVisible();
}

test("starts only on demand, reports progress, cancels and refreshes the partial scan after restoration", async ({ page, feed }) => {
  feed.setHistory(empty);
  await page.goto("/fm");
  await expect(receiver(page)).toContainText(station.name);
  await expect.poll(() => feed.connections).toBeGreaterThan(0);
  await open(page);
  const panel = explorer(page);
  const start = panel.getByRole("button", { name: "Start FM survey" });
  await expect(start).toBeEnabled();
  await expect(panel).toContainText("No saved surveys yet.");
  expect(feed.patches).toEqual([]);
  await start.click();
  await expect(progress(page)).toHaveAttribute("value", "1");
  await expect(progress(page)).toHaveAttribute("max", "15");
  const reads = feed.historyReads.length;
  feed.update({ scan: { id: partial.id, stage: "verify", index: 2, total: 5, freqHz: 91_900_000, originHz: 99_900_000, found: 1, cancelling: false } });
  await expect(panel).toContainText("Verifying");
  await expect(progress(page)).toHaveAttribute("value", "2");
  await expect(panel.getByRole("button", { name: "Cancel FM survey" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(launcher(page)).toBeFocused();
  expect(feed.patches).toEqual([{ scan: "start" }]);
  await page.getByRole("button", { name: "Cancel FM survey" }).click();
  await open(page);
  await expect(panel).toContainText("Restoring 99.90 MHz");
  await expect(panel.getByRole("button", { name: "Cancel FM survey" })).toBeDisabled();
  expect(feed.historyReads.length - reads).toBeLessThan(3);
  feed.setHistory({ ...empty, scans: [partial] });
  feed.update({ scan: null, scanMessage: "Survey cancelled. Returned to 99.90 MHz." });
  await expect(panel).toContainText("Survey cancelled. Returned to 99.90 MHz.");
  await expect(panel).toContainText("Partial · Cancelled");
  await expect(panel.getByRole("button", { name: "Compare surveys" })).toBeDisabled();
  await expect(receiver(page)).toContainText(station.name);
  expect(feed.patches).toEqual([{ scan: "start" }, { scan: "cancel" }]);
});

test("a survey tune never adopts a same-frequency station in another city filter", async ({ page, feed }) => {
  await page.goto("/fm");
  const list = page.getByLabel("FM stations", { exact: true });
  await expect(list).toContainText("Radio Nervion");
  await page.getByLabel("FM city", { exact: true }).selectOption("es-palencia");
  await expect(list.locator('[data-station-id="es-palencia-radio-5-88"]')).toBeVisible();
  await open(page);
  const panel = explorer(page);
  await panel.getByLabel("Saved survey").selectOption(recent.id);
  await panel.getByRole("button", { name: "Listen to 88.00 MHz" }).click();
  await expect(panel).toBeHidden();
  expect(feed.patches[0].station).toEqual({ id: "dial:88000000", name: "FM 88.00", freqMhz: 88 });
  expect(feed.patches[0].site).toEqual(site);
  await expect(receiver(page)).not.toContainText("Radio 5");
});

test("compares complete surveys and keeps observed RDS, catalog names, favoriting and live tune separate", async ({ page, feed }, info) => {
  feed.enableAudio();
  await page.goto("/fm");
  await expect(receiver(page)).toContainText(station.name);
  await expect(page.getByLabel("FM stations", { exact: true })).toContainText("Radio Nervion");
  await open(page);
  const panel = explorer(page);
  await expect(panel).toContainText("Simulated");
  await panel.getByLabel("Saved survey").selectOption(recent.id);
  await expect(panel.getByRole("img", { name: "Survey frequency plot" })).toBeVisible();
  await expect(panel.locator(".fm-scan-axis span").first()).toHaveText("87.5");
  await expect(panel.locator(".fm-scan-axis span").last()).toHaveText("108");
  await expect(panel.getByText(/^Complete · 2 confirmed ·/)).toBeVisible();
  const match = panel.getByRole("listitem").filter({ hasText: "88.00 MHz" });
  await expect(match).toContainText("Catalog candidates");
  await expect(match).toContainText("Radio Nervion");
  await expect(match).toContainText("Observed PS");
  await expect(match).toContainText("AIR ONE");
  await expect(match).toContainText("4321");
  await expect(match).toContainText("90.10 MHz");
  await panel.getByRole("button", { name: "Compare surveys" }).click();
  const before = panel.getByLabel("Baseline survey");
  const after = panel.getByLabel("Compared survey");
  await expect(before.locator("option")).toHaveCount(3);
  await expect(after.locator("option")).toHaveCount(3);
  await expect(before).toHaveValue(old.id);
  await expect(after).toHaveValue(recent.id);
  await expect(panel.getByRole("row", { name: /106\.30 MHz/ })).toContainText("Added");
  await expect(panel.getByRole("row", { name: /91\.90 MHz/ })).toContainText("Missing");
  const changed = panel.getByRole("row", { name: /88\.00 MHz/ });
  await expect(changed).toContainText("PI changed");
  await expect(changed).toContainText("+4.5 dB");
  await before.selectOption(oldest.id);
  await expect(changed).toContainText("−5.5 dB");
  await expect(changed).not.toContainText("PI changed");
  await page.screenshot({ path: info.outputPath("comparison-desktop.png") });
  await panel.getByRole("button", { name: "Survey results" }).click();
  const favorite = panel.getByRole("button", { name: "Add FM 106.30 to favorites" });
  await favorite.click();
  await expect(panel.getByRole("button", { name: "Remove FM 106.30 from favorites" })).toHaveAttribute("aria-pressed", "true");
  expect(feed.libraryEdits).toEqual([{ op: "add", station: { module: "fm", freqHz: addedHz, sourceId: `dial:${addedHz}`, label: "FM 106.30", bandId: null, channelNumber: null } }]);
  await panel.getByRole("button", { name: "Listen to 106.30 MHz" }).click();
  await expect(panel).toBeHidden();
  await expect(receiver(page)).toContainText("106.30");
  expect(feed.patches).toHaveLength(1);
  expect(feed.patches[0].station?.freqMhz).toBe(106.3);
  await expect.poll(() => feed.audioReads).toBeGreaterThan(0);
  const replay = receiver(page).getByRole("group", { name: "FM replay" });
  await expect.poll(async () => Number(await replay.getByRole("slider", { name: "Replay position" }).getAttribute("min"))).toBeLessThan(-1);
});

test("binds history to the site, ignores delayed old-site data and explains why another-site receiver cannot start", async ({ page, feed }) => {
  const release = feed.holdHistory(site.key);
  try {
    await page.goto("/fm");
    await expect.poll(() => feed.historyReads).toContain(site.key);
    await page.getByRole("button", { name: /^Edit global operating location/ }).click();
    const location = page.getByRole("dialog", { name: "Configure operating location" });
    await location.getByRole("textbox", { name: "Search city" }).fill("Madrid");
    await location.getByRole("button", { name: /^Madrid\b/ }).click();
    await location.getByRole("button", { name: "Save location" }).click();
    await expect.poll(() => feed.historyReads).toContain("city:es-madrid");
    await open(page);
    const panel = explorer(page);
    await expect(panel).toContainText("Madrid");
    await expect(panel).toContainText("No saved surveys yet.");
    await expect(panel).toContainText("Tune an FM station at this site");
    await expect(panel.getByRole("button", { name: "Start FM survey" })).toBeDisabled();
    await release();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await expect(panel.getByLabel("Saved survey")).toHaveCount(0);
    expect(feed.patches).toEqual([]);
  } finally { void release(); }
});

test("does not read history on other modules and recovers a transient active-site history error", async ({ page, feed }) => {
  await page.goto("/pmr");
  await expect(receiver(page)).toContainText(station.name);
  await expect(launcher(page)).toHaveCount(0);
  expect(feed.historyReads).toEqual([]);
  feed.failHistory(true);
  await page.goto("/fm");
  await open(page);
  await expect(explorer(page).getByRole("alert")).toContainText("FM history unavailable");
  feed.failHistory(false);
  await expect(explorer(page).getByLabel("Saved survey")).toBeVisible({ timeout: 15_000 });
  await expect(explorer(page).getByRole("alert")).toHaveCount(0);
  expect(feed.patches).toEqual([]);
});

test.describe("compact survey panel", () => {
  test.use({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });
  test("fits next to the standard tuner and restores focus without stealing station height", async ({ page, feed }, info) => {
    await page.goto("/fm");
    const list = page.getByLabel("FM stations", { exact: true });
    await expect(list.getByRole("button", { name: /^Listen to/ }).first()).toBeVisible();
    const height = () => list.evaluate((element) => element.clientHeight);
    const before = await height();
    expect(before).toBeGreaterThanOrEqual(108);
    await expect(launcher(page)).toBeVisible();
    await launcher(page).tap();
    const panel = explorer(page);
    await expect(panel).toBeInViewport();
    await panel.getByLabel("Saved survey").selectOption(recent.id);
    await expect(panel.getByRole("img", { name: "Survey frequency plot" })).toBeInViewport();
    expect(await panel.evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(await panel.evaluate((node) => node.clientWidth));
    expect(await height()).toBe(before);
    const close = panel.getByRole("button", { name: "Close FM band explorer" });
    expect((await close.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: info.outputPath("survey-mobile-320.png") });
    const ticks = panel.locator(".fm-scan-axis span");
    const heights = await ticks.evaluateAll((elements) => elements.map((el) => el.getBoundingClientRect().height));
    expect(heights.length).toBe(5);
    expect(Math.max(...heights)).toBeLessThanOrEqual(16);
    await panel.getByRole("button", { name: "Listen to 106.30 MHz" }).click({ trial: true });
    await expect(close).toBeInViewport();
    await close.tap();
    await expect(launcher(page)).toBeFocused();
    await launcher(page).tap();
    await panel.getByRole("button", { name: "Start FM survey" }).click();
    await expect(progress(page)).toBeVisible();
    await close.tap();
    await expect(launcher(page)).toBeFocused();
    expect(await height()).toBe(before);
    await launcher(page).tap();
    await expect(panel.getByRole("button", { name: "Cancel FM survey" })).toBeEnabled();
    expect(feed.patches).toEqual([{ scan: "start" }]);
  });
});
