import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CaptureStorage, StorageAction, StorageCapture } from "../../src/lib/capture-storage";
import type { RuntimeDiagnostics } from "../../src/lib/runtime-diagnostics";
import type { SystemStatus } from "../../src/lib/system-status";

const gib = 1024 ** 3;
const sampledAt = Date.UTC(2026, 11, 27, 16, 20);
const thresholdKey = "hackrf-webui.capture-storage.threshold-gib.v1";
const storageRoute = /\/api\/runtime\/storage(?:\?|$)/;
const hardware = {
  state: "disconnected", cliAvailable: false, binaryAvailable: false, ffmpegAvailable: false,
  binaryPath: "", product: "", firmware: "", hardware: "", serial: "", message: "Fixture receiver offline", activeStream: null,
} satisfies RuntimeDiagnostics["hardware"];
const diagnostics = {
  generatedAt: new Date(sampledAt).toISOString(), app: { name: "Fixture", version: "0.0.0" },
  system: { node: "v24.22.2", platform: "linux", arch: "x64", cpus: 2 },
  modes: { simulator: true, replay: true, authTokenConfigured: false, publicTokenConfigured: false, allowedOriginsConfigured: false },
  env: {}, paths: {}, hardware, services: { ais: { state: "stopped", message: "" }, adsb: { state: "stopped", message: "" }, radio: { stats: {}, liveSessionCount: 0, listenerCount: 0 } },
  warnings: [],
};
// Also isolate the status console once StoragePanel is mounted by its owner.
const systemStatus = {
  sampledAt, version: "0.0.0", node: "v24.22.2", platform: "linux", arch: "x64", release: "0.0.0", cpus: 2,
  host: { cpuPercent: null, totalBytes: null, availableBytes: null, temperatureC: null, uptimeSeconds: null, mainsOnline: null, battery: null },
  simulator: true, replay: true, hardware: { state: "disconnected", product: "", hardware: "", firmware: "", usbLink: null },
  sessions: [], clients: 0, ais: "stopped", adsb: "stopped", alerts: [], events: [], historyAvailable: false,
} satisfies SystemStatus;
const passiveFixtures: Record<string, unknown> = {
  "/api/hardware": hardware,
  "/api/runtime/diagnostics": diagnostics,
  "/api/runtime/status": systemStatus,
  "/api/radio/sessions": { sessions: [] },
  "/api/library": { folders: [], favorites: [], recents: [] },
};
const shot = (name: string) => path.resolve(process.cwd(), "../qa/status/media", `${name}.png`);
const makeCapture = (number: number, patch: Partial<StorageCapture> = {}): StorageCapture => ({
  id: `fixture-${number}`, module: "pmr", startedAtMs: sampledAt - number * 60_000,
  freqHz: 446_006_250, review: "discarded", protected: false, bytes: 125_000_000, files: 2,
  issue: null, exportable: true, blockedReason: null, ...patch,
});
const baseCaptures = () => [
  makeCapture(1),
  makeCapture(2, { module: "airband", freqHz: 121_500_000, review: "kept", blockedReason: "Kept by review" }),
  makeCapture(3, { module: "maritime", freqHz: 156_800_000, review: "pending", protected: true, blockedReason: "Explicitly protected" }),
  makeCapture(4, { module: "morse", freqHz: 7_030_000, review: "flagged", issue: "missing", files: 0, bytes: 0, exportable: false, blockedReason: "Source file missing" }),
];

// A real tiny ustar fixture: manifest plus exact bytes for each selected capture.
function archive(ids: string[]) {
  const files = [["manifest.json", JSON.stringify({ captures: ids.map(id => ({ id, module: "pmr" })) })], ...ids.map(id => [`${id}.wav`, "fixture media"] )];
  return Buffer.concat([...files.flatMap(([name, text]) => {
    const data = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(name);
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.fill(32, 148, 156);
    header.write("0", 156);
    header.write("ustar\0" + "00", 257);
    header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
    return [header, data, Buffer.alloc((512 - (data.length % 512)) % 512)];
  }), Buffer.alloc(1024)]);
}

async function fixture(page: Page, initial = baseCaptures(), baseURL?: string) {
  const state = {
    captures: initial,
    summary: { sampledAt, totalBytes: 64 * gib, usedBytes: 56 * gib, freeBytes: 6 * gib, writable: true, partial: false } as Pick<CaptureStorage, "sampledAt" | "totalBytes" | "usedBytes" | "freeBytes" | "writable" | "partial">,
    gets: [] as string[], posts: [] as StorageAction[], httpError: false, deleteConflict: false, exportTooBig: false,
    holdNextGet: undefined as Promise<void> | undefined,
  };
  await page.context().route(/^https?:\/\//, route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== baseURL) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.fallback();
    if (request.method() === "GET" && Object.hasOwn(passiveFixtures, url.pathname)) {
      return route.fulfill({ json: passiveFixtures[url.pathname] });
    }
    return route.abort();
  });
  await page.route(storageRoute, async route => {
    const url = new URL(route.request().url());
    if (route.request().method() === "GET") {
      state.gets.push(url.search);
      if (state.httpError) return route.fulfill({ status: 503, json: { message: "Fixture storage offline" } });
      const pageNumber = Number(url.searchParams.get("page") ?? 1);
      const filter = url.searchParams.get("filter") ?? "all";
      const chosenModule = url.searchParams.get("module");
      const rows = state.captures.filter(row => (!chosenModule || chosenModule === row.module) && (filter === "all" ||
        (filter === "protected" && row.protected) || (filter === "discarded" && row.review === "discarded") || (filter === "issues" && !!row.issue)));
      const json: CaptureStorage = {
        ...state.summary,
        usage: { wav: gib, iq: 3 * gib, other: 12_345, maps: null, database: 6_000_000 },
        modules: (["pmr", "airband", "maritime", "morse"] as const).map(moduleName => {
          const captures = state.captures.filter(row => row.module === moduleName);
          return { module: moduleName, bytes: captures.reduce((total, row) => total + row.bytes, 0), captures: captures.length };
        }),
        issues: { orphanFiles: 3, orphanBytes: 6_700, missing: 1, incomplete: 2, unsafe: 4 },
        captures: rows.slice((pageNumber - 1) * 25, pageNumber * 25), totalCaptures: rows.length, page: pageNumber,
      };
      const wait = state.holdNextGet;
      state.holdNextGet = undefined;
      await wait;
      return route.fulfill({ json });
    }
    expect(route.request().method()).toBe("POST");
    const action = route.request().postDataJSON() as StorageAction;
    state.posts.push(action);
    if (action.action === "export") {
      if (state.exportTooBig) return route.fulfill({ status: 413, json: { message: "Export too large. Select fewer captures." } });
      return route.fulfill({ headers: { "content-type": "application/x-tar", "content-disposition": "attachment; filename=captures.tar" }, body: archive(action.ids) });
    }
    if (action.action === "preview") return route.fulfill({ json: { ticket: "fixture-ticket", bytes: 125_000_000 * action.ids.length, files: 2 * action.ids.length, count: action.ids.length, expiresAt: sampledAt + 60_000, validForMs: 60_000 } });
    if (action.action === "delete" && state.deleteConflict) return route.fulfill({ status: 409, json: { message: "Capture inventory changed. Preview again." } });
    if (action.action === "delete") state.captures = state.captures.filter(row => !action.ids.includes(row.id));
    if (action.action === "protect") state.captures = state.captures.map(row => action.ids.includes(row.id)
      ? { ...row, protected: action.protected, blockedReason: action.protected ? "Explicitly protected" : row.review === "kept" ? "Kept by review" : null }
      : row);
    return route.fulfill({ json: { count: action.ids.length } });
  });
  return state;
}

const panelFor = (page: Page) => page.getByRole("region", { name: "Capture storage" });
const controlsFor = (page: Page) => panelFor(page).getByRole("region", { name: "Capture inventory" });

async function open(page: Page) {
  await page.clock.install({ time: sampledAt });
  await page.goto("/runtime");
  await expect(panelFor(page)).toBeVisible({ timeout: 1_500 });
}

async function noOverflow(page: Page) {
  expect(await panelFor(page).evaluate(el => ({ pastPanel: el.scrollWidth > el.clientWidth + 1, pastViewport: el.getBoundingClientRect().right > window.innerWidth })))
    .toEqual({ pastPanel: false, pastViewport: false });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(() => innerWidth));
}

test("summarizes storage, estimates duration and remembers the low-space threshold", async ({ page, baseURL }) => {
  await fixture(page, undefined, baseURL);
  await open(page);
  const panel = panelFor(page);
  await expect(panel.getByText("6 GiB", { exact: true })).toBeVisible();
  await expect(panel.getByText("64 GiB", { exact: true })).toBeVisible();
  // 2 GiB reserved for root count as free blocks, but not as recording capacity.
  await expect(panel.getByText("87.5% used · whole volume", { exact: true })).toBeVisible();
  await noOverflow(page);
  await expect(panel.getByText("17.9 h", { exact: true })).toBeVisible();
  await expect(panel.getByText("0.44 h", { exact: true })).toBeVisible();
  await expect(panel.getByText(/50 kHz.*mono.*16-bit/)).toBeVisible();
  await expect(panel.getByText(/2 MS\/s.*cs8/)).toBeVisible();
  await expect(panel.getByText("Maps", { exact: true })).toBeVisible();
  await expect(panel.getByText("Database", { exact: true })).toBeVisible();
  await expect(panel.getByText(/3 unlinked files.*never deleted/i)).toBeVisible();
  const threshold = panel.getByRole("spinbutton", { name: "Low-space threshold (GiB)" });
  await threshold.fill("8");
  await threshold.press("Enter");
  await expect(panel.getByText(/Low space: less than 8 GiB/)).toBeVisible();
  const alerts = page.getByRole("region", { name: "Current alerts" });
  await expect(alerts).toContainText("Low capture space");
  await expect(alerts.getByRole("link", { name: "Check storage" })).toHaveAttribute("href", "#capture-storage");
  if (process.env.CAPTURE_STORAGE_SCREENSHOTS) await panel.screenshot({ path: shot("desktop-storage") });
  await page.reload();
  await expect(threshold).toHaveValue("8");
  await expect(panel.getByText(/Low space: less than 8 GiB/)).toBeVisible();
  await threshold.fill("0");
  await threshold.press("Enter");
  await expect(panel.getByText(/Low space: less than/)).toHaveCount(0);
});

// Each visible label with the size and contrast actually painted, dimming of unavailable controls included.
function paintedText(page: Page) {
  return panelFor(page).evaluate(panel => {
    const channels = (value: string) => {
      const [r = 0, g = 0, b = 0, a = 1] = (value.match(/[\d.]+/g) ?? []).map(Number);
      return { rgb: [r, g, b], a };
    };
    const over = (top: { rgb: number[]; a: number }, below: number[]) => top.rgb.map((c, i) => c * top.a + below[i] * (1 - top.a));
    const luminance = (rgb: number[]) => rgb.map(c => c / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    return [...panel.querySelectorAll<HTMLElement>("*")].flatMap(el => {
      const own = [...el.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent?.trim()).filter(Boolean).join(" ");
      const text = el instanceof HTMLSelectElement ? el.selectedOptions[0]?.text ?? "" : own;
      if (!text || el instanceof HTMLOptionElement || !el.checkVisibility({ visibilityProperty: true })) return [];
      const styles: CSSStyleDeclaration[] = [];
      for (let node: Element | null = el; node; node = node.parentElement) styles.unshift(getComputedStyle(node));
      // A dimmed control fades its label and its fill together into whatever lies behind it.
      const start = styles.findIndex(style => Number(style.opacity) < 1);
      const dim = styles.reduce((total, style) => total * Number(style.opacity), 1);
      const paint = (from: number[], list: CSSStyleDeclaration[]) => list.reduce((below, style) => over(channels(style.backgroundColor), below), from);
      const backdrop = paint([255, 255, 255], start < 0 ? styles : styles.slice(0, start));
      const fill = start < 0 ? backdrop : paint(backdrop, styles.slice(start));
      const style = styles[styles.length - 1];
      const fade = (rgb: number[]) => rgb.map((c, i) => c * dim + backdrop[i] * (1 - dim));
      const ink = over(channels(style.color), fill);
      const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      return [{ text: text.slice(0, 48), px: parseFloat(style.fontSize), contrast: ratio(luminance(fade(ink)), luminance(fade(fill))),
        undimmed: ratio(luminance(ink), luminance(fill)), unavailable: el.matches(":disabled"), cursor: style.cursor }];
    });
  });
}

for (const width of [1280, 320]) {
  test(`dates, sizes, reasons and unavailable actions stay readable at ${width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 800 });
    await fixture(page, undefined, baseURL);
    await open(page);
    const list = controlsFor(page);
    const dialog = page.getByRole("dialog", { name: "Confirm capture cleanup" });
    await expect(list.getByRole("listitem")).toHaveCount(4);
    const hardToRead = async () => (await paintedText(page)).filter(row => row.px < 13 || row.contrast < 4.5);

    // Nothing selected: Clear, Export, Preview and both page buttons are unavailable.
    const idle = await paintedText(page);
    const unavailable = idle.filter(row => row.unavailable);
    expect(unavailable.map(row => row.text)).toEqual(expect.arrayContaining(["Clear", "Export selected", "Preview cleanup", "Next page"]));
    expect.soft(idle.filter(row => row.px < 13 || row.contrast < 4.5)).toEqual([]);
    // Compare each action with its own full-opacity colors, including the tinted export button.
    expect.soft(unavailable.filter(row => row.cursor !== "not-allowed" || row.contrast > row.undimmed * 0.75).map(row => row.text)).toEqual([]);

    // A kept recording in the selection: highlighted rows, the explanation and a blocked cleanup.
    await list.getByRole("checkbox", { name: /PMR/ }).check();
    await list.getByRole("checkbox", { name: /Airband/ }).check();
    await expect(list.getByText(/Cleanup requires writable storage/)).toBeVisible();
    await expect(list.getByRole("button", { name: "Preview cleanup" })).toBeDisabled();
    expect.soft(await hardToRead()).toEqual([]);
    await noOverflow(page);

    // The confirmation, and the same dialog once its preview has expired.
    await list.getByRole("checkbox", { name: /Airband/ }).uncheck();
    await list.getByRole("button", { name: "Preview cleanup" }).click();
    await expect(dialog).toBeVisible();
    expect.soft(await hardToRead()).toEqual([]);
    await page.clock.fastForward(61_000);
    await expect(dialog.getByRole("alert")).toContainText("Preview expired");
    await expect(dialog.getByRole("button", { name: "Delete 1 capture" })).toBeDisabled();
    expect.soft(await hardToRead()).toEqual([]);
    await noOverflow(page);
  });
}

test("survives denied preference storage and distinguishes missing, read-only, partial and empty on 320px", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await page.addInitScript(key => {
    const { getItem, setItem } = Storage.prototype;
    Storage.prototype.getItem = function (name) {
      if (name === key) throw new DOMException("fixture", "SecurityError");
      return getItem.call(this, name);
    };
    Storage.prototype.setItem = function (name, value) {
      if (name === key) throw new DOMException("fixture", "SecurityError");
      return setItem.call(this, name, value);
    };
  }, thresholdKey);
  const state = await fixture(page, [], baseURL);
  Object.assign(state.summary, { totalBytes: null, usedBytes: null, freeBytes: null, partial: true, writable: false });
  state.httpError = true;
  await open(page);
  const panel = panelFor(page);
  await expect(panel.getByRole("alert")).toContainText("Fixture storage offline");
  state.httpError = false;
  await panel.getByRole("button", { name: "Refresh storage" }).click();
  await expect(panel.getByText(/Storage capacity unavailable/)).toBeVisible();
  await expect(panel.getByText(/Capture storage is not writable/)).toBeVisible();
  await expect(panel.getByText(/Inventory is partial/)).toBeVisible();
  await expect(panel.getByText(/No captures match/)).toBeVisible();
  const threshold = panel.getByRole("spinbutton", { name: "Low-space threshold (GiB)" });
  await threshold.fill("12");
  await threshold.press("Enter");
  await expect(threshold).toHaveValue("12");
  await noOverflow(page);
  if (process.env.CAPTURE_STORAGE_SCREENSHOTS) await panel.screenshot({ path: shot("mobile-unavailable") });
  expect(state.posts).toEqual([]);
});

test("protects independently of review, exports exact selected tar bytes and refuses ineligible batches", async ({ page, baseURL }) => {
  const state = await fixture(page, undefined, baseURL);
  await open(page);
  const list = controlsFor(page);
  const kept = list.getByRole("listitem").filter({ hasText: "121.500 MHz" });
  await expect(kept.getByText("Kept", { exact: true })).toBeVisible();
  await kept.getByRole("button", { name: /^Lock capture/ }).click();
  await expect(kept.getByRole("button", { name: /^Unlock capture/ })).toBeEnabled();
  await expect(kept.getByText("Kept", { exact: true })).toBeVisible();
  await kept.getByRole("button", { name: /^Unlock capture/ }).click();
  await expect(kept.getByRole("button", { name: /^Lock capture/ })).toBeEnabled();
  expect(state.posts).toEqual([
    { action: "protect", ids: ["fixture-2"], protected: true },
    { action: "protect", ids: ["fixture-2"], protected: false },
  ]);
  await kept.getByRole("checkbox").check();
  await list.getByRole("checkbox", { name: /446\.006.*PMR|PMR.*446\.006/i }).check();
  const exportButton = list.getByRole("button", { name: "Export selected" });
  await expect(list.getByRole("button", { name: "Preview cleanup" })).toBeDisabled();
  state.exportTooBig = true;
  await exportButton.click();
  await expect(panelFor(page).getByRole("alert")).toContainText("Select fewer captures");
  await expect(exportButton).toBeEnabled();
  state.exportTooBig = false;
  let releaseRefresh!: () => void;
  state.holdNextGet = new Promise<void>(resolve => { releaseRefresh = resolve; });
  const getsBeforeDownload = state.gets.length;
  try {
    const [download] = await Promise.all([page.waitForEvent("download"), exportButton.click()]);
    expect(download.suggestedFilename()).toMatch(/\.tar$/);
    const sent = state.posts.at(-1);
    expect(sent?.action).toBe("export");
    expect(sent?.ids.slice().sort()).toEqual(["fixture-1", "fixture-2"]);
    expect(await readFile(await download.path())).toEqual(archive(sent!.ids));
    await expect.poll(() => state.gets.length, { timeout: 1_500 }).toBeGreaterThan(getsBeforeDownload);
    await expect(exportButton).toBeDisabled();
    const checkbox = kept.getByRole("checkbox");
    await expect(checkbox).toBeDisabled();
    expect(await checkbox.evaluate(el => [el, el.closest("label")!].map(node => getComputedStyle(node).cursor)))
      .toEqual(["not-allowed", "not-allowed"]);
  } finally {
    releaseRefresh();
  }
  await expect(kept.getByRole("checkbox")).toBeEnabled();
  await expect(kept.getByRole("checkbox")).toHaveCSS("cursor", "pointer");
  await list.getByRole("button", { name: "Select page" }).click();
  await expect(exportButton).toBeDisabled();
  await expect(list.getByRole("button", { name: "Preview cleanup" })).toBeDisabled();
});

test("deletes only behind a separate confirmation bound to the preview and recovers from conflict", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  const state = await fixture(page, undefined, baseURL);
  await open(page);
  const list = controlsFor(page);
  const pmr = list.getByRole("checkbox", { name: /PMR/ });
  const preview = list.getByRole("button", { name: "Preview cleanup" });
  const dialog = page.getByRole("dialog", { name: "Confirm capture cleanup" });
  await pmr.check();
  await preview.click();
  await expect(dialog).toContainText("119 MiB");
  await expect(dialog).toContainText("2 files");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  expect(await dialog.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
  })).toBe(true);
  expect(state.posts).toEqual([{ action: "preview", ids: ["fixture-1"] }]);
  if (process.env.CAPTURE_STORAGE_SCREENSHOTS) {
    await page.screenshot({ path: shot("mobile-confirm-cleanup") });
  }
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(preview).toBeFocused();
  expect(state.posts).toHaveLength(1);
  await page.clock.fastForward(10_000);
  await preview.click();
  await expect(dialog).toBeVisible();
  const getCount = state.gets.length;
  await page.clock.fastForward(51_000);
  expect(state.gets).toHaveLength(getCount);
  state.deleteConflict = true;
  await dialog.getByRole("button", { name: "Delete 1 capture" }).click();
  await expect(panelFor(page).getByRole("alert")).toContainText("Preview again");
  await expect(pmr).not.toBeChecked();
  await expect.poll(() => state.gets.length).toBeGreaterThan(getCount);
  expect(state.posts.at(-1)).toEqual({ action: "delete", ids: ["fixture-1"], ticket: "fixture-ticket" });
  state.deleteConflict = false;
  await pmr.check();
  await preview.click();
  await dialog.getByRole("button", { name: "Delete 1 capture" }).click();
  await expect(pmr).toHaveCount(0);
  await expect(panelFor(page).getByRole("status").filter({ hasText: "Deleted 1 capture" })).toBeVisible();
  await noOverflow(page);
  if (process.env.CAPTURE_STORAGE_SCREENSHOTS) await panelFor(page).screenshot({ path: shot("mobile-storage") });
});

test("does not submit an expired preview", async ({ page, baseURL }) => {
  const state = await fixture(page, undefined, baseURL);
  await open(page);
  const list = controlsFor(page);
  await list.getByRole("checkbox", { name: /PMR/ }).check();
  await list.getByRole("button", { name: "Preview cleanup" }).click();
  const dialog = page.getByRole("dialog", { name: "Confirm capture cleanup" });
  const remove = dialog.getByRole("button", { name: "Delete 1 capture" });
  await expect(remove).toBeEnabled();
  await page.clock.fastForward(61_000);
  await expect(dialog.getByText(/Preview expired/)).toBeVisible();
  await expect(remove).toBeDisabled();
  expect(state.posts.map(action => action.action)).toEqual(["preview"]);
});

test("refreshes the summary without dropping unchanged selections and resets selection for inventory, filter and page changes", async ({ page, baseURL }) => {
  const rows = [...baseCaptures(), ...Array.from({ length: 22 }, (_, i) => makeCapture(i + 5))];
  const state = await fixture(page, rows, baseURL);
  await open(page);
  const panel = panelFor(page);
  const list = controlsFor(page);
  const first = list.getByRole("checkbox", { name: /PMR/ }).first();
  await first.check();
  state.summary.freeBytes = 7 * gib;
  await page.clock.fastForward(61_000);
  await expect(panel.getByText("7 GiB", { exact: true })).toBeVisible();
  await expect(first).toBeChecked();
  state.captures = state.captures.map((row, i) => i ? row : { ...row, bytes: row.bytes + 1 });
  await panel.getByRole("button", { name: "Refresh storage" }).click();
  await expect(first).not.toBeChecked();
  await first.check();
  await list.getByRole("button", { name: "Next page" }).click();
  await expect(list.getByText(/Page 2 of 2/)).toBeVisible();
  await expect(list.getByRole("checkbox")).toHaveCount(1);
  await expect(list.getByRole("checkbox")).not.toBeChecked();
  await list.getByRole("checkbox").check();
  await list.getByLabel("Capture filter").selectOption("issues");
  await expect(list.getByText(/Page 1 of 1/)).toBeVisible();
  await expect(list.getByRole("checkbox")).not.toBeChecked();
  await list.getByLabel("Capture module").selectOption("morse");
  await expect.poll(() => state.gets.at(-1)).toMatch(/module=morse/);
  const query = new URLSearchParams(state.gets.at(-1));
  expect(query.get("filter")).toBe("issues");
  expect(query.get("page")).toBe("1");
  expect(state.posts).toEqual([]);
});

test("a delayed inventory cannot replace a newer query", async ({ page, baseURL }) => {
  const state = await fixture(page, undefined, baseURL);
  let release!: () => void;
  state.holdNextGet = new Promise<void>(resolve => { release = resolve; });
  try {
    await open(page);
    const list = controlsFor(page);
    await expect(panelFor(page).getByText("Loading capture storage…")).toBeVisible();
    await list.getByLabel("Capture module").selectOption("morse");
    await expect(list.getByText("7.030 MHz")).toBeVisible();
    release();
    await expect(list.getByRole("checkbox")).toHaveCount(1);
    await expect(list.getByText("446.006 MHz")).toHaveCount(0);
    expect(state.posts).toEqual([]);
  } finally {
    release();
  }
});

test("cleanup confirmation uses elapsed time even with a skewed browser clock", async ({ page, baseURL }) => {
  const state = await fixture(page, undefined, baseURL);
  await page.clock.install({ time: sampledAt + 90_000 });
  await page.goto("/runtime");
  const list = controlsFor(page);
  await list.getByRole("checkbox", { name: /PMR/ }).check();
  await list.getByRole("button", { name: "Preview cleanup" }).click();
  const prompt = page.getByRole("dialog", { name: "Confirm capture cleanup" });
  const remove = prompt.getByRole("button", { name: "Delete 1 capture" });
  await expect(remove).toBeEnabled({ timeout: 3500 });
  await page.clock.setSystemTime(sampledAt + 300_000);
  await remove.click();
  await expect.poll(() => state.posts.map(op => op.action)).toEqual(["preview", "delete"]);
});