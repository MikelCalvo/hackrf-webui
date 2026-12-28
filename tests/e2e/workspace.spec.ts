import { expect, test, type Locator, type Page } from "@playwright/test";

const views = [
  { width: 1920, height: 887 },
  { width: 1366, height: 680 },
  { width: 1024, height: 768 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
];
const modules = [
  ["fm", "Filters", "Station details"],
  ["pmr", "Bands", "Scanner"],
  ["airband", "Bands", "Scanner"],
  ["maritime", "Bands", "Scanner"],
  ["morse", "Filters", "Decode evidence"],
  ["ais", "Receiver", "Contacts"],
  ["adsb", "Receiver", "Contacts"],
] as const;
const prefsKey = "hackrf-webui.radio-workspace.v1";

function seedConfiguredLocation() {
  // Keep the independent first-run modal out of workspace interaction tests.
  localStorage.setItem("hackrf-webui.location.v2", JSON.stringify({
    version: 2,
    configured: true,
    sourceMode: "catalog",
    gpsdFallbackMode: "catalog",
    catalogScope: {},
    mapPin: null,
    updatedAt: "2026-08-12T00:00:00.000Z",
  }));
}

function panelToggle(page: Page, name: string) {
  return page.getByRole("button", { name: new RegExp(`^(Show|Hide) ${name}$`, "i") });
}

async function widthOf(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return box!.width;
}

async function isOnScreen(locator: Locator, page: Page) {
  await expect(locator).toBeVisible();
  await expect.poll(async () => {
    const rect = await locator.boundingBox();
    const view = page.viewportSize()!;
    if (!rect || rect.x < 0 || rect.y < 0 || rect.x + rect.width > view.width + 1 || rect.y + rect.height > view.height + 1) return false;
    return locator.evaluate((el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      const hit = document.elementFromPoint(x + width / 2, y + height / 2);
      return el.contains(hit);
    });
  }).toBe(true);
}

test.beforeEach(async ({ page, baseURL }) => {
  await page.addInitScript(seedConfiguredLocation);
  const origin = new URL(baseURL!).origin;
  await page.route("**/*", (route) => {
    // Never request third-party tiles or other external resources.
    return new URL(route.request().url()).origin === origin ? route.continue() : route.abort();
  });
});

for (const viewport of views) {
  test(`${viewport.width}×${viewport.height}: every radio workspace has a usable center`, async ({ page }) => {
    await page.setViewportSize(viewport);
    for (const [routeId, left, right] of modules) {
      await page.goto(`/${routeId}`);
      const center = page.getByRole("main");
      const minimum = viewport.width >= 900 ? 400 : viewport.width - 80;
      expect(await widthOf(center), `${routeId} center width`).toBeGreaterThanOrEqual(minimum);
      const drawer = viewport.width < 900;
      await expect(panelToggle(page, left)).toHaveAttribute("aria-expanded", String(!drawer));
      await expect(panelToggle(page, right)).toHaveAttribute("aria-expanded", String(!drawer));
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
      if (routeId === "ais" || routeId === "adsb") {
        expect((await page.locator(".leaflet-container").boundingBox())?.height).toBeGreaterThan(300);
        await isOnScreen(page.getByRole("button", { name: "Fit contacts" }), page);
        await isOnScreen(page.getByRole("button", { name: "Zoom in" }), page);
      }
    }
  });
}

test("resizes both desktop sides by pointer and keyboard and restores their defaults", async ({ page }) => {
  await page.setViewportSize(views[0]);
  await page.goto("/pmr");
  for (const [label, delta, key] of [["Bands", 80, "ArrowRight"], ["Scanner", -80, "ArrowLeft"]] as const) {
    const panel = page.getByRole("complementary", { name: label });
    const handle = page.getByRole("separator", { name: `Resize ${label}` });
    const original = await widthOf(panel);
    const bounds = (await handle.boundingBox())!;
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + delta, y + 45, { steps: 6 });
    await page.mouse.up();
    await expect.poll(() => widthOf(panel)).toBe(original + Math.abs(delta));
    await handle.press(key);
    await expect.poll(() => widthOf(panel)).toBeGreaterThan(original + Math.abs(delta));
    const saved = await widthOf(panel);
    await page.reload();
    await expect.poll(() => widthOf(panel)).toBe(saved);
    await handle.dblclick();
    await expect.poll(() => widthOf(panel)).toBe(original);
    await handle.press("End");
    expect(await widthOf(panel)).toBeGreaterThan(original);
    await handle.press("Home");
    expect(await widthOf(panel)).toBeLessThan(original);
    await handle.dblclick();
  }
});

test("persists each desktop collapse independently and focus mode restores both previous states", async ({ page }) => {
  await page.setViewportSize(views[0]);
  await page.goto("/pmr");
  const center = page.getByRole("main");
  const original = await widthOf(center);
  await panelToggle(page, "Bands").click();
  await expect(page.getByRole("complementary", { name: "Bands" })).toBeHidden();
  await expect.poll(() => widthOf(center)).toBeGreaterThan(original);
  const preFocus = await widthOf(center);
  const focus = page.getByRole("button", { name: "Focus mode" });
  await focus.click();
  await expect(focus).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("complementary", { name: "Scanner" })).toBeHidden();
  await expect.poll(() => widthOf(center)).toBeGreaterThan(preFocus);
  await focus.click();
  await expect.poll(() => widthOf(center)).toBe(preFocus);
  await expect(page.getByRole("complementary", { name: "Bands" })).toBeHidden();
  await expect(page.getByRole("complementary", { name: "Scanner" })).toBeVisible();
  await panelToggle(page, "Scanner").click();
  await page.reload();
  for (const name of ["Bands", "Scanner"]) await expect(panelToggle(page, name)).toHaveAttribute("aria-expanded", "false");
  await page.goto("/maritime");
  for (const name of ["Bands", "Scanner"]) await expect(panelToggle(page, name)).toHaveAttribute("aria-expanded", "true");
});

test("validates stored widths and states and keeps working with blocked storage", async ({ page }) => {
  await page.setViewportSize(views[0]);
  await page.goto("/pmr");
  const bands = page.getByRole("complementary", { name: "Bands" });
  const scanner = page.getByRole("complementary", { name: "Scanner" });
  const defaults = [await widthOf(bands), await widthOf(scanner)];
  await page.evaluate((key) => {
    localStorage.setItem(`${key}.pmr`, '{"leftWidth":"wide","rightWidth":1e999,"leftCollapsed":"yes","rightCollapsed":1}');
  }, prefsKey);
  await page.reload();
  await expect(bands).toBeVisible();
  await expect(scanner).toBeVisible();
  expect([await widthOf(bands), await widthOf(scanner)]).toEqual(defaults);
  await page.addInitScript((prefix) => {
    const { getItem, setItem } = Storage.prototype;
    Object.defineProperty(Storage.prototype, "getItem", { value(key: string) {
      if (key.startsWith(prefix)) throw new DOMException("Denied", "SecurityError");
      return getItem.call(this, key);
    } });
    Object.defineProperty(Storage.prototype, "setItem", { value(key: string, value: string) {
      if (key.startsWith(prefix)) throw new DOMException("Denied", "SecurityError");
      setItem.call(this, key, value);
    } });
  }, prefsKey);
  await page.reload();
  await panelToggle(page, "Bands").click();
  await expect(bands).toBeHidden();
  await panelToggle(page, "Bands").click();
  await expect(bands).toBeVisible();
});

test("mobile drawers trap and restore focus, dismiss on backdrop or Escape, and keep the same panel DOM on resize", async ({ page }) => {
  await page.setViewportSize(views[0]);
  await page.goto("/morse");
  const input = page.getByRole("spinbutton", { name: "MORSE dwell" });
  await input.fill("17");
  const originalNode = await input.elementHandle();
  await page.setViewportSize(views[4]);
  await expect(input).toBeHidden();
  const opener = panelToggle(page, "Filters");
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Filters" });
  const close = dialog.getByRole("button", { name: "Close Filters" });
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("spinbutton", { name: "MORSE hold" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await expect(input).toHaveValue("17");
  expect(await input.evaluate((node, original) => node === original, originalNode)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
  const other = panelToggle(page, "Decode evidence");
  await other.click();
  await expect(page.getByRole("dialog", { name: "Decode evidence" })).toBeVisible();
  await page.mouse.click(4, 420);
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(other).toBeFocused();
  await opener.click();
  // Observe each committed layout, not just CSS visibility during resize.
  // A hidden drawer alone does not establish that the desktop panel took over.
  await expect(dialog).toBeVisible();
  await page.setViewportSize(views[0]);
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("complementary", { name: "Filters" })).toBeVisible();
  await expect(input).toHaveValue("17");
  await page.setViewportSize(views[4]);
  await expect(input).toBeHidden();
  await expect(opener).toHaveAttribute("aria-expanded", "false");
});

test("touch users can see a manual play button without hovering", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, viewport: views[4], hasTouch: true });
  try {
    await context.addInitScript(seedConfiguredLocation);
    const origin = new URL(baseURL!).origin;
    await context.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    await page.goto("/pmr");
    const play = page.getByRole("main").getByRole("button", { name: /^Listen to CH1$/ }).first();
    await isOnScreen(play, page);
    await expect(play).toHaveCSS("opacity", "1");
  } finally {
    await context.close();
  }
});

for (const [routeId, label] of [["pmr", "Start scan"], ["airband", "Start Scanning"], ["maritime", "Start Scanning"]] as const) {
  test(`${routeId}: start/stop stays on screen after scrolling and collapsing scanner panels`, async ({ page, request }) => {
    const hardware = await request.get("/api/hardware");
    expect(await hardware.json()).toMatchObject({ product: "HackRF Simulator", serial: "SIMULATED" });
    await page.setViewportSize(views[1]);
    await page.goto(`/${routeId}`);
    const start = page.getByRole("button", { name: new RegExp(`${label}$`, "i") });
    await isOnScreen(start, page);
    const scanner = page.getByRole("complementary", { name: "Scanner" });
    const scrollOffset = await scanner.evaluate((node) => {
      const scrollArea = [node, ...node.querySelectorAll("div, aside")].find((candidate) =>
        candidate.scrollHeight > candidate.clientHeight + 20 && /auto|scroll/.test(getComputedStyle(candidate).overflowY));
      if (!scrollArea) return 0;
      scrollArea.scrollTop = scrollArea.scrollHeight;
      return scrollArea.scrollTop;
    });
    expect(scrollOffset).toBeGreaterThan(0);
    await isOnScreen(start, page);
    await panelToggle(page, "Scanner").click();
    await isOnScreen(start, page);
    const started = page.waitForResponse((response) => response.url().endsWith("/api/radio/sessions") && response.request().method() === "POST");
    await start.click();
    const response = await started;
    expect(response.status()).toBe(201);
    const { id } = await response.json();
    try {
      await page.setViewportSize(views[4]);
      const stop = page.getByRole("button", { name: "Stop Scanning" });
      await isOnScreen(stop, page);
      const stopped = page.waitForResponse((response) => response.url().endsWith(`/api/radio/sessions/${id}`) && response.request().method() === "DELETE");
      await stop.click();
      expect((await stopped).status()).toBe(204);
    } finally {
      await request.delete(`/api/radio/sessions/${id}`);
    }
  });
}

for (const [routeId, contact, detail] of [["ais", "BILBAO EXPRESS", "Selected Vessel"], ["adsb", "IBE042L", "Selected Aircraft"]] as const) {
  test(`${routeId}: replay map keeps selection and working controls when details and contacts are hidden`, async ({ page, request }) => {
    const feed = await request.get(`/api/${routeId}`);
    expect((await feed.json()).runtime.binaryPath).toBe(`replay://${routeId}`);
    await page.setViewportSize(views[1]);
    await page.goto(`/${routeId}`);
    const map = page.locator(".leaflet-container");
    const mapNode = await map.elementHandle();
    const contacts = page.getByRole("complementary", { name: "Contacts" });
    await contacts.getByRole("button", { name: new RegExp(contact) }).click();
    await expect(page.getByText(detail, { exact: true })).toBeVisible();
    const fit = page.getByRole("button", { name: "Fit contacts" });
    const zoom = page.getByRole("button", { name: "Zoom in" });
    await isOnScreen(fit, page);
    const toggle = panelToggle(page, "Contacts");
    await expect(toggle).toHaveCount(1);
    const initialWidth = await widthOf(map);
    await toggle.click();
    await expect.poll(() => widthOf(map)).toBeGreaterThan(initialWidth);
    await page.setViewportSize(views[4]);
    expect(await map.evaluate((node, original) => node === original, mapNode)).toBe(true);
    await isOnScreen(fit, page);
    await isOnScreen(zoom, page);
    await page.getByRole("button", { name: "Hide selection details" }).click();
    await expect(page.getByText(detail, { exact: true })).toBeHidden();
    await fit.click();
    await zoom.click();
    await page.getByRole("button", { name: "Show selection details" }).click();
    await expect(page.getByText(detail, { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: detail }).getByText(contact, { exact: true })).toBeVisible();
    await toggle.click();
    await expect(page.getByRole("dialog", { name: "Contacts" })).toBeVisible();
  });
}

test("mobile navigation exposes every module and keeps the queue below its toolbar", async ({ page }) => {
  await page.setViewportSize(views[4]);
  await page.goto("/sigint");
  const nav = page.getByRole("navigation", { name: "Radio modules" });
  const queue = page.getByTestId("sigint-capture-queue");
  const toolbar = page.getByLabel("Open filters", { exact: true }).locator("..");
  await expect(toolbar).toBeVisible();
  const top = (await queue.boundingBox())!.y;
  const bounds = (await toolbar.boundingBox())!;
  expect(top).toBeGreaterThanOrEqual(bounds.y + bounds.height - 1);
  for (const link of await nav.getByRole("link").all()) await isOnScreen(link, page);
});

test("last PMR channel stays reachable above the dock on a short phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 625 });
  await page.goto("/pmr");
  const last = page.getByRole("button", { name: "Listen to CH16", exact: true });
  await last.scrollIntoViewIfNeeded();
  await isOnScreen(last, page);
});

test("a receiver handover can be cancelled from the manual-tune drawer", async ({ page, request }) => {
  expect((await (await request.get("/api/hardware")).json()).product).toBe("HackRF Simulator");
  await page.setViewportSize(views[4]);
  await page.goto("/pmr");
  await page.getByRole("button", { name: "Listen to CH1", exact: true }).click();
  const bar = page.getByRole("region", { name: "Active receiver" });
  await expect(bar).toContainText("446.00625 MHz");
  const [owner] = (await (await request.get("/api/radio/sessions")).json()).sessions;
  try {
    await page.locator('nav a[href="/airband"]').click();
    await panelToggle(page, "Bands").click();
    await page.getByLabel(/manual frequency/i).fill("121.500");
    await page.getByRole("button", { name: /Tune$/i }).click();
    const dialog = page.getByRole("dialog", { name: "Switch receiver?" });
    await expect(dialog.getByText("Cancel")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "Bands" })).toBeVisible();
    expect((await (await request.get("/api/radio/sessions")).json()).sessions[0].id).toBe(owner.id);
  } finally {
    await request.delete(`/api/radio/sessions/${owner.id}`);
  }
});
