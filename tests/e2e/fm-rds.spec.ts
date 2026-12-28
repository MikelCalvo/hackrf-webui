import { execFileSync } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { expect, test as base, type Page } from "@playwright/test";
import type { FmRds } from "../../src/lib/fm-rds";
import type { FmSessionSnapshot } from "../../src/lib/radio-session";

const sessions = "/api/radio/sessions";
const id = "fm-rds-fixture";
const events = `${sessions}/${id}/events`;
const controls = { lna: 24, vga: 20, audioGain: 1 };
const station = { id: "dial:99900000", name: "Fixture catalog name", freqMhz: 99.9 };
const nextStation = { id: "dial:100000000", name: "Second catalog name", freqMhz: 100 };
const radioText = "Studio <em>message</em> - no song inferred from this";
type Snapshot = FmSessionSnapshot & { rds?: FmRds | null };

function decoded(overrides: Partial<FmRds> = {}): FmRds {
  return {
    freqHz: 99_900_000, updatedAt: new Date().toISOString(), pi: "E123", ps: "AIR ONE",
    radioText, pty: 10, ptyLabel: "Pop Music", alternativeFrequenciesHz: [90_100_000, 102_700_000],
    artist: "Fixture Artist", title: "Fixture Title", ...overrides,
  };
}

const tuner = (page: Page) => page.getByRole("region", { name: "FM tuner" });
const status = (page: Page) => tuner(page).getByRole("status", { name: "Live RDS status" });
const detailsButton = (page: Page) => tuner(page).getByRole("button", { name: "Live RDS details" });
const details = (page: Page) => page.getByRole("dialog", { name: "Live RDS" });

// Keep EventSource native: a test-only loopback endpoint sends real SSE frames
// and can end/reopen its connections independently of the session list response.
async function fixture(page: Page, baseURL: string) {
  const startedAt = new Date().toISOString();
  const active: Snapshot = {
    id, kind: "fm", module: "fm", state: "active", startedAt, updatedAt: startedAt,
    controls, activeStation: station, pendingStation: null, streamId: "fixture-stream",
    telemetry: null, spectrum: null, audioAvailable: false, lastError: null, message: "Listening",
    rds: null,
  };
  let snapshot: Snapshot | null = active;
  let revision = Date.now();
  let autoSnapshot = true;
  let connections = 0;
  let listReads = 0;
  let audio: Buffer | null = null;
  const clients = new Set<ServerResponse>();
  const mutations: string[] = [];
  const unexpected: string[] = [];
  let holdTune: (() => Promise<void>) | undefined;
  const frame = () => `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
  const server = createServer((req, res) => {
    if (req.url !== events || req.method !== "GET") { res.writeHead(404).end(); return; }
    connections++;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "Access-Control-Allow-Origin": baseURL });
    res.write("retry: 50\n\n");
    clients.add(res);
    res.on("close", () => clients.delete(res));
    if (autoSnapshot && snapshot) res.write(frame());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const sseOrigin = `http://127.0.0.1:${address.port}`;
  const publish = (patch: Partial<Snapshot>) => {
    revision = Math.max(Date.now(), revision + 1);
    snapshot = { ...(snapshot ?? active), updatedAt: new Date(revision).toISOString(), ...patch };
    for (const client of clients) client.write(frame());
  };
  try {
    await page.route(/^https?:\/\//, async (route) => {
      const { origin, pathname } = new URL(route.request().url());
      const method = route.request().method();
      if (origin === sseOrigin && pathname === events && method === "GET") return route.continue();
      if (origin !== baseURL) return route.abort();
      if (!pathname.startsWith("/api/")) return route.continue();
      if (method !== "GET") mutations.push(`${method} ${pathname}`);
      if (method === "GET" && pathname === sessions) {
        listReads++;
        return route.fulfill({ json: { sessions: snapshot ? [snapshot] : [] } });
      }
      if (method === "GET" && pathname === events) {
        return route.fulfill({ status: 307, headers: { Location: sseOrigin + events } });
      }
      if (method === "GET" && pathname === `${sessions}/${id}/audio` && audio) {
        return route.fulfill({ contentType: "audio/mpeg", body: audio });
      }
      if (method === "PATCH" && pathname === `${sessions}/${id}`) {
        const body = route.request().postDataJSON();
        if (body.station) {
          await holdTune?.();
          publish({ state: "tuning", pendingStation: body.station });
        } else if (body.seek) {
          publish({ seeking: body.seek });
        }
        return route.fulfill({ json: snapshot });
      }
      if (method === "DELETE" && pathname === `${sessions}/${id}`) {
        snapshot = null;
        return route.fulfill({ status: 204 });
      }
      if (method === "GET") {
        if (pathname === "/api/fm/history") return route.fulfill({ json: { simulated: false, stations: [], scans: [] } });
        if (pathname === "/api/hardware") return route.fulfill({ json: { state: "ready", available: true, product: "Fixture receiver", activeStream: null } });
        if (pathname === "/api/runtime/diagnostics") return route.fulfill({ json: { warnings: [], services: { ais: { state: "idle" }, adsb: { state: "idle" } } } });
        if (["/api/settings", "/api/activity-summary", "/api/command-palette", "/api/library", "/api/spectrum"].includes(pathname)) {
          return route.fulfill({ status: 503 });
        }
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
  } catch (error) {
    server.closeAllConnections();
    server.close();
    throw error;
  }
  return {
    publish, mutations, unexpected,
    get connections() { return connections; },
    get listReads() { return listReads; },
    disableRdsField: () => { if (snapshot) delete snapshot.rds; },
    disconnect: () => { autoSnapshot = false; for (const client of clients) client.end(); },
    holdRetune: () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      holdTune = () => gate;
      return release;
    },
    enableAudio: () => {
      // Silence only: the replay UI needs real decoded frames, not a radio source.
      audio = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono",
        "-t", "25", "-b:a", "64k", "-f", "mp3", "pipe:1"]);
      publish({ audioAvailable: true });
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

const test = base.extend<{ feed: Awaited<ReturnType<typeof fixture>> }>({
  feed: async ({ page, baseURL }, run) => {
    const feed = await fixture(page, baseURL!);
    try { await run(feed); }
    finally { await feed.close(); }
    expect(feed.unexpected).toEqual([]);
  },
});

test("receiver bar labels live text separately and clears it on a scan or feed loss", async ({ page, feed }) => {
  await page.goto("/fm");
  const bar = page.getByRole("region", { name: "Active receiver" });
  await expect(status(page)).toContainText("Searching");
  feed.publish({ rds: decoded() });
  await expect(bar).toContainText(station.name);
  await expect(bar).toContainText("Live RDS");
  await expect(bar).toContainText(radioText);
  await expect(bar.locator("em")).toHaveCount(0);
  feed.publish({ scan: { id: "scan", originHz: 99900000, stage: "sweep", index: 1, total: 21,
    freqHz: 88000000, cancelling: false, found: 0 } });
  await expect(bar).not.toContainText(radioText);
  await expect(tuner(page).getByLabel("Dial frequency in MHz")).toBeDisabled();
  await expect(status(page)).toHaveCount(0);
  feed.publish({ scan: null, rds: decoded() });
  await expect(bar).toContainText(radioText);
  feed.disconnect();
  await expect(bar).not.toContainText(radioText);
});

test("shows synchronized live fields without changing the catalog or receiver", async ({ page, feed }, info) => {
  await page.goto("/fm");
  await expect(page.getByRole("region", { name: "Active receiver" })).toContainText(station.name);
  await expect.poll(() => feed.connections).toBeGreaterThan(0);
  await expect(status(page)).toContainText("Searching");
  feed.publish({ rds: decoded() });
  await expect(status(page)).toContainText("Decoded");
  await expect(detailsButton(page)).toContainText("AIR ONE");
  await expect(detailsButton(page)).toHaveAccessibleDescription("AIR ONE");
  expect(feed.connections, "RDS shares the receiver session event stream").toBe(1);
  await expect(page.getByLabel("FM stations", { exact: true })).not.toContainText("AIR ONE");
  await detailsButton(page).focus();
  await expect(detailsButton(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(details(page)).toBeVisible();
  await expect(details(page).getByRole("button", { name: "Close live RDS details" })).toBeFocused();
  for (const text of ["E123", "AIR ONE", "Pop Music (10)", radioText, "90.1 MHz", "102.7 MHz", "Fixture Artist", "Fixture Title"]) {
    await expect(details(page).getByText(text, { exact: true })).toBeVisible();
  }
  await expect(details(page).locator("em")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("desktop-details.png") });
  await page.keyboard.press("Escape");
  await expect(details(page)).toBeHidden();
  await expect(detailsButton(page)).toBeFocused();
  await page.screenshot({ path: info.outputPath("desktop-tuner.png") });
  expect(feed.mutations).toEqual([]);
});

test("hides old RDS through local retune, mismatched snapshots, seek and stop", async ({ page, feed }) => {
  feed.publish({ rds: decoded() });
  await page.goto("/fm");
  await expect(status(page)).toContainText("Decoded");
  const finishTune = feed.holdRetune();
  try {
    const dial = tuner(page).getByLabel("Dial frequency in MHz");
    await dial.fill("100.00");
    await dial.press("Enter");
    await expect.poll(() => feed.mutations).toEqual([`PATCH ${sessions}/${id}`]);
    await expect(detailsButton(page)).toBeHidden();
  } finally { finishTune(); }
  await expect(tuner(page)).toContainText("Tuning…");
  feed.publish({ state: "active", pendingStation: null, activeStation: nextStation, streamId: "next-stream", rds: decoded() });
  await expect(tuner(page)).toContainText(nextStation.name);
  await expect(detailsButton(page)).toBeHidden();
  feed.publish({ rds: decoded({ freqHz: 100_000_000, ps: null, pi: "B234", artist: null, title: null }) });
  await expect(detailsButton(page)).toContainText("B234");
  await detailsButton(page).click();
  await expect(details(page).getByText(radioText, { exact: true })).toBeVisible();
  for (const label of ["Artist", "Title", "PS · Service name"]) await expect(details(page).getByText(label, { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await tuner(page).getByRole("button", { name: "Seek higher signal" }).click();
  await expect(tuner(page).getByRole("button", { name: "Cancel seek" })).toBeVisible();
  await expect(detailsButton(page)).toBeHidden();
  feed.publish({ seeking: null, rds: decoded({ freqHz: 100_000_000, ps: "AFTER" }) });
  await expect(detailsButton(page)).toContainText("AFTER");
  await page.getByRole("button", { name: "Stop receiver" }).click();
  await expect(page.getByRole("region", { name: "Active receiver" })).toBeHidden();
  await expect(status(page)).toHaveCount(0);
  expect(feed.mutations).toEqual([`PATCH ${sessions}/${id}`, `PATCH ${sessions}/${id}`, `DELETE ${sessions}/${id}`]);
});

test("clears open details on SSE loss despite a successfully polled session", async ({ page, feed }) => {
  feed.publish({ rds: decoded() });
  await page.goto("/fm");
  await expect(status(page)).toContainText("Decoded");
  await detailsButton(page).click();
  await expect(details(page).getByText("Fixture Title", { exact: true })).toBeVisible();
  const old = decoded({ title: "Last Live Sample" });
  feed.publish({ rds: old });
  await expect(details(page).getByText("Last Live Sample", { exact: true })).toBeVisible();
  const before = { reads: feed.listReads, connections: feed.connections };
  feed.disconnect();
  await expect(details(page)).toBeHidden({ timeout: 1_500 });
  await expect(status(page)).toContainText("No RDS");
  await expect.poll(() => feed.listReads).toBeGreaterThan(before.reads);
  await expect.poll(() => feed.connections).toBeGreaterThan(before.connections);
  await expect(page.getByRole("region", { name: "Active receiver" })).toContainText(station.name);
  await expect(detailsButton(page)).toBeHidden();
  // A new outer snapshot on reconnect must not revive the exact old RDS sample.
  feed.publish({ rds: old, message: "Replayed snapshot" });
  await expect(page.getByRole("region", { name: "Active receiver" }).getByText("active", { exact: true }))
    .toHaveAttribute("title", "Replayed snapshot");
  await expect(status(page)).toContainText("No RDS");
  await expect(detailsButton(page)).toBeHidden();
  feed.publish({ rds: decoded({ ps: "RECOVERY", title: null, artist: null }) });
  await expect(detailsButton(page)).toContainText("RECOVERY");
  await expect(details(page)).toBeHidden();
  expect(feed.mutations).toEqual([]);
});

test("expires aged metadata on a stalled SSE feed and accepts a fresh frame", async ({ page, feed }) => {
  feed.disableRdsField();
  await page.goto("/fm");
  await expect(status(page)).toContainText("No RDS");
  feed.publish({ rds: decoded({ updatedAt: new Date(Date.now() - 3_000).toISOString() }) });
  await expect(status(page)).toContainText("Decoded");
  await expect(status(page)).toContainText("No RDS");
  await expect(tuner(page).getByText("AIR ONE", { exact: true })).toHaveCount(0);
  feed.publish({ rds: decoded({ ps: "FRESH" }) });
  await expect(detailsButton(page)).toContainText("FRESH");
  feed.publish({ rds: null });
  await expect(status(page)).toContainText("No RDS");
  expect(feed.mutations).toEqual([]);
});

test("keeps metadata live while replay is paused behind live audio", async ({ page, feed }) => {
  feed.enableAudio();
  feed.publish({ rds: decoded() });
  await page.goto("/fm");
  const bar = page.getByRole("region", { name: "Active receiver" });
  await bar.getByRole("button", { name: "Resume receiver audio" }).click();
  const replay = bar.getByRole("group", { name: "FM replay" });
  await expect.poll(async () => Number(await replay.getByRole("slider", { name: "Replay position" }).getAttribute("min"))).toBeLessThan(-1);
  await replay.getByRole("button", { name: "Back 10 seconds" }).click();
  await expect(replay.getByRole("slider", { name: "Replay position" })).toHaveAttribute("aria-valuetext", /behind live/);
  await replay.getByRole("button", { name: "Pause replay" }).click();
  await expect(replay.getByRole("button", { name: "Play replay" })).toBeVisible();
  feed.publish({ rds: decoded({ title: "Newest Live Title" }) });
  await detailsButton(page).click();
  await expect(details(page).getByText("Newest Live Title", { exact: true })).toBeVisible();
  await expect(details(page).getByText("Fixture Title", { exact: true })).toHaveCount(0);
  expect(feed.mutations).toEqual([]);
});

test.describe("mobile", () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });
  test("RDS fits inside the dial without taking station height", async ({ page, feed }, info) => {
    feed.disableRdsField();
    await page.goto("/fm");
    await expect(status(page)).toContainText("No RDS");
    const list = page.getByLabel("FM stations", { exact: true });
    await expect(list.getByRole("button", { name: /^Listen to/ }).first()).toBeVisible();
    for (const width of [360, 320]) {
      await page.setViewportSize({ width, height: width === 360 ? 740 : 568 });
      feed.publish({ rds: null });
      const metrics = () => list.evaluate((el) => ({
        top: el.getBoundingClientRect().top, height: el.clientHeight,
        dial: el.previousElementSibling!.getBoundingClientRect().height,
      }));
      const before = await metrics();
      expect(before.height).toBeGreaterThanOrEqual(108);
      expect(before.dial).toBe(127); // Existing 38 px heading, 43 px controls, 45 px scale + border.
      feed.publish({ rds: decoded({ ps: "AIR ONE ", radioText: "X".repeat(64) }) });
      await expect(detailsButton(page)).toBeInViewport();
      expect(await metrics()).toEqual(before);
      const box = (await detailsButton(page).boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(24);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      await page.screenshot({ path: info.outputPath(`mobile-${width}-tuner.png`) });
      await detailsButton(page).tap();
      await expect(details(page).getByText("X".repeat(64), { exact: true })).toBeInViewport();
      expect(await metrics()).toEqual(before);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: info.outputPath(`mobile-${width}-details.png`) });
      const close = details(page).getByRole("button", { name: "Close live RDS details" });
      expect((await close.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await close.tap();
      await expect(details(page)).toBeHidden();
      await list.getByRole("button", { name: /^Listen to/ }).first().tap({ trial: true });
    }
    expect(feed.mutations).toEqual([]);
  });
});
