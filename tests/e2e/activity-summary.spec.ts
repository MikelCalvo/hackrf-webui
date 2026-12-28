import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { expect, test } from "@playwright/test";

const KEY = "hackrf-webui.activity-seen.v1";
const root = path.join(process.cwd(), ".hermes", "e2e");
const endpoint = /\/api\/activity-summary(?:\?|$)/;

function seedArchive(countNewer = 0) {
  const id = `digest-${randomUUID()}`;
  const db = new Database(path.join(root, "app.sqlite"), { fileMustExist: true });
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  const now = Date.now();
  const older = now - 48 * 3_600_000;
  const add = db.prepare(`INSERT INTO capture_sessions
    (id, module, reason, status, started_at_ms, freq_hz, created_at_ms, updated_at_ms, metadata_json)
    VALUES (?, 'pmr', 'activity', 'saved', ?, 446006250, ?, ?, ?)`);
  function capture(suffix: string, label: string, when: number) {
    add.run(`${id}-${suffix}`, when, when, when, JSON.stringify({ label }));
  }
  db.transaction(() => {
    capture("old", "Synthetic old digest recording", older);
    capture("new", "Synthetic pending digest recording", now - 2_500);
    capture("kept", "Synthetic kept digest recording", now - 2_000);
    for (let i = 0; i < countNewer; i++) capture(`filler-${i}`, `Filler capture ${i}`, now - 1_500 + i);
    db.prepare(`INSERT INTO capture_reviews (capture_session_id, status, priority, created_at_ms, updated_at_ms)
      VALUES (?, 'kept', 'normal', ?, ?)`).run(`${id}-kept`, now, now);
    db.prepare(`INSERT INTO capture_files (id, capture_session_id, kind, format, relative_path, byte_size, created_at_ms)
      VALUES (?, ?, 'audio', 'wav', ?, 132, ?)`).run(`${id}-audio`, `${id}-old`, `${id}/fixture.wav`, older);
  })();
  db.prepare(`INSERT INTO capture_files (id, capture_session_id, kind, format, relative_path, byte_size, created_at_ms)
    VALUES (?, ?, 'raw_iq', 'cs8', ?, 1250000000, ?)`).run(`${id}-iq`, `${id}-new`, `${id}/fixture.cs8`, now - 2_500);
  const wav = Buffer.alloc(132);
  wav.write("RIFF", 0); wav.writeUInt32LE(124, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(88, 40);
  const media = path.join(root, "captures", id);
  mkdirSync(media, { recursive: true });
  writeFileSync(path.join(media, "fixture.wav"), wav);
  return { id, cleanup() {
    db.prepare("DELETE FROM capture_sessions WHERE id GLOB ?").run(`${id}-*`);
    db.close();
    rmSync(media, { recursive: true, force: true });
  } };
}

test.beforeEach(async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    localStorage.setItem("hackrf-webui.location.v2", JSON.stringify({
      version: 2, configured: true, sourceMode: "catalog", gpsdFallbackMode: "catalog",
      catalogScope: {}, mapPin: null, updatedAt: new Date().toISOString(),
    }));
  });
  const origin = new URL(baseURL!).origin;
  await page.context().route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
});

test("digest opens on demand, follows the exact pending window, and only marks a successful snapshot on explicit action", async ({ page }) => {
  const fixture = seedArchive();
  try {
    await page.setViewportSize({ width: 390, height: 625 });
    let loads = 0;
    await page.route(endpoint, (route) => {
      loads++;
      return loads === 1 ? route.fulfill({ status: 503 }) : route.continue();
    });
    await page.goto("/fm");
    const opener = page.getByRole("button", { name: "While you were away" });
    await expect(opener).toBeInViewport({ ratio: 1 });
    expect(loads).toBe(0);
    await opener.press("Enter");
    const dialog = page.getByRole("dialog", { name: "While you were away" });
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((el) => el.matches("dialog:modal"))).toBe(true);
    await expect(dialog.getByRole("alert")).toHaveText(/could not load activity/i);
    await expect(dialog.getByRole("button", { name: "Mark seen" })).toBeDisabled();
    expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBeNull();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
    const loaded = page.waitForResponse((response) => endpoint.test(response.url()) && response.ok());
    await opener.click();
    const snapshot = await (await loaded).json();
    await expect(dialog.getByText(/Last 24 hours/)).toBeVisible();
    await expect.soft(dialog.getByText("1.25 GB", { exact: true })).toBeVisible();
    await expect.soft(dialog.getByTitle(`${snapshot.captures.bytes.toLocaleString("en")} bytes`)).toBeVisible();
    if (snapshot.receiver.sinceMs > snapshot.window.fromMs) {
      await expect.soft(dialog.getByText(/Partial history/)).toBeVisible();
    }
    await page.keyboard.press("Control+k");
    await expect(page.getByRole("dialog", { name: "Command palette" })).toHaveCount(0);
    const pending = dialog.getByRole("link", { name: "View pending in SIGINT" });
    const all = dialog.getByRole("link", { name: "View captures in SIGINT" });
    const exact = `/sigint?savedFrom=${snapshot.window.fromMs}&savedBefore=${snapshot.window.toMs}`;
    await expect(all).toHaveAttribute("href", exact);
    await expect(pending).toHaveAttribute("href", `${exact}&reviewStatus=pending`);
    const readDetail = page.waitForRequest((req) => new URL(req.url()).pathname === `/api/sigint/captures/${fixture.id}-new`);
    await pending.click();
    expect(new URL((await readDetail).url()).searchParams.get("analysis")).toBe("existing");
    const queue = page.getByTestId("sigint-capture-queue");
    await expect(queue.getByRole("button", { name: /Synthetic pending digest recording/ })).toBeVisible();
    await expect(queue.getByRole("button", { name: /Synthetic (old|kept) digest recording/ })).toHaveCount(0);
    expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBeNull();

    const latest = page.waitForResponse((response) => endpoint.test(response.url()) && response.ok());
    await opener.click();
    const visible = await (await latest).json();
    await dialog.getByRole("button", { name: "Mark seen" }).click();
    await expect(dialog).toBeHidden();
    expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe(String(visible.window.toMs));
    const acknowledged = page.waitForRequest((request) => endpoint.test(request.url()));
    await opener.click();
    expect(new URL((await acknowledged).url()).searchParams.get("since")).toBe(String(visible.window.toMs));
    await expect(dialog.getByText(/Since last marked seen/)).toBeVisible();
    expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe(String(visible.window.toMs));
  } finally { fixture.cleanup(); }
});

test("an open summary refreshes without acknowledging, and a failed refresh cannot mark seen", async ({ page }) => {
  await page.clock.install();
  let requests = 0;
  await page.route(endpoint, (route) => ++requests === 1 ? route.continue() : route.fulfill({ status: 503 }));
  await page.goto("/fm");
  const opener = page.getByRole("button", { name: "While you were away" });
  await page.clock.fastForward(61_000);
  expect(requests).toBe(0);
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "While you were away" });
  await expect(dialog.getByRole("button", { name: "Mark seen" })).toBeEnabled();
  await page.clock.fastForward(61_000);
  await expect(dialog.getByRole("alert")).toHaveText(/could not load activity/i);
  await expect(dialog.getByRole("button", { name: "Mark seen" })).toBeDisabled();
  expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBeNull();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.clock.fastForward(61_000);
  expect(requests).toBe(2);
});

test("exact capture links select old evidence on initial and same-page navigation without autoplay", async ({ page }) => {
  const fixture = seedArchive(52);
  const detail = page.getByTestId("sigint-evidence-detail");
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    const layoutKey = "hackrf-webui.sigint-layout.v1";
    await page.goto("/fm");
    await page.evaluate((key) => localStorage.setItem(key, JSON.stringify({ filtersCollapsed: false, detailCollapsed: true })), layoutKey);
    expect(await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}").detailCollapsed, layoutKey)).toBe(true);
    const opened = page.waitForRequest((req) => new URL(req.url()).pathname === `/api/sigint/captures/${fixture.id}-old`);
    await page.goto(`/sigint?capture=${fixture.id}-old`);
    expect(new URL((await opened).url()).searchParams.get("analysis")).toBe("existing");
    await expect(detail.getByRole("heading", { name: "Synthetic old digest recording" })).toBeVisible();
    await expect(page.locator(`[data-capture-row="${fixture.id}-old"]`)).toHaveAttribute("aria-pressed", "true");
    await expect(detail.locator("audio")).toBeVisible();
    await expect(detail.locator("audio")).toHaveJSProperty("paused", true);
    expect(await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}").detailCollapsed, layoutKey)).toBe(true);
    // Next integrates the browser history API with the app navigation state.
    await page.evaluate((id) => history.pushState(null, "", `/sigint?capture=${id}-kept`), fixture.id);
    await expect(detail.getByRole("heading", { name: "Synthetic kept digest recording" })).toBeVisible();
    await page.evaluate((id) => history.pushState(null, "", `/sigint?capture=${id}-missing`), fixture.id);
    await expect(page.getByTestId("sigint-capture-queue")).toContainText("No captures match");
    await expect(detail.getByRole("heading", { name: /Synthetic.*digest recording/ })).toHaveCount(0);
  } finally { fixture.cleanup(); }
});

test("managed simulator receiver usage reaches the real summary and is retained after stop", async ({ request }) => {
  const since = Date.now();
  const response = await request.post("/api/radio/sessions", {
    data: { kind: "fm", module: "fm", station: { id: "digest-fm", freqMhz: 99.5, name: "Digest simulator" }, controls: { lna: 16, vga: 20, audioGain: 1 } },
    headers: { "X-Receiver-Session": "idle" },
  });
  await expect(response).toBeOK();
  const { id } = await response.json();
  async function receiver() {
    const digest = await request.get(`/api/activity-summary?since=${since}`);
    expect(digest.status()).toBe(200);
    expect(digest.headers()["cache-control"]).toBe("no-store");
    return (await digest.json()).receiver;
  }
  try {
    await expect.poll(async () => (await receiver()).uptimeMs).toBeGreaterThan(0);
  } finally { await request.delete(`/api/radio/sessions/${id}`); }
  const stopped = await receiver();
  expect(stopped.byModule).toEqual([{ module: "fm", uptimeMs: stopped.uptimeMs }]);
  expect(stopped.uptimeMs).toBeGreaterThan(0);
  await expect.poll(async () => (await receiver()).uptimeMs).toBe(stopped.uptimeMs);
});
