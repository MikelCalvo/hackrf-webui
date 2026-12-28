import path from "node:path";
import Database from "better-sqlite3";
import { expect, test, type Page } from "@playwright/test";

const sessions = "/api/radio/sessions";
const search = "/api/command-palette";
const pmr = {
  kind: "narrowband", module: "pmr", mode: "manual",
  controls: { lna: 16, vga: 12, audioGain: 2 }, bandId: "pmr446",
  channels: [{ id: "pmr446-1", bandId: "pmr446", number: 1, label: "CH1", freqMhz: 446.00625 }],
  manualChannelId: "pmr446-1", squelch: 0.02, dwellTime: 4, holdTime: 3, location: null,
};

function palette(page: Page) {
  return page.getByRole("dialog", { name: "Command palette" });
}
function query(page: Page) {
  return palette(page).getByRole("combobox", { name: "Search commands" });
}
async function open(page: Page, chord = "Control+k") {
  // Wait for the dashboard's stable shell rather than sending a key before hydration.
  const trigger = page.getByRole("button", { name: "Open command palette" });
  await expect(trigger).toBeEnabled();
  await page.keyboard.press(chord);
  await expect(query(page)).toBeFocused();
}
function recordWrites(page: Page) {
  const verbs: string[] = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.startsWith(sessions) && req.method() !== "GET") verbs.push(req.method());
  });
  return verbs;
}

test.beforeEach(async ({ page, request }) => {
  expect((await (await request.get("/api/hardware")).json()).product).toBe("HackRF Simulator");
  expect((await (await request.get(sessions)).json()).sessions).toEqual([]);
  await page.addInitScript(() => {
    localStorage.setItem("hackrf-webui.location.v2", JSON.stringify({
      version: 2, configured: true, sourceMode: "catalog", gpsdFallbackMode: "catalog",
      catalogScope: { regionId: "europe", regionName: "Europe", countryId: "spain", countryCode: "ES",
        countryName: "Spain", cityId: "es-bilbao", cityName: "Bilbao", latitude: 43.26, longitude: -2.93 },
      mapPin: null, updatedAt: "2026-08-12T00:00:00.000Z",
    }));
    localStorage.setItem("hackrf-webui.custom-stations.v1", JSON.stringify([{
      id: "palette-preset", name: "Quartz FM Preset", freqMhz: 101.9,
      location: { regionId: "europe", regionName: "Europe", countryId: "spain", countryCode: "ES", countryName: "Spain", cityId: "es-bilbao", cityName: "Bilbao", label: "Bilbao, Spain" },
      description: "Synthetic local preset", tags: ["custom"], source: "Browser local preset", verifiedAt: "2026-08-12", curated: false,
    }]));
  });
});

test.afterEach(async ({ request }) => {
  if ((await (await request.get("/api/hardware")).json()).product !== "HackRF Simulator") return;
  for (const { id } of (await (await request.get(sessions)).json()).sessions) {
    await request.delete(`${sessions}/${encodeURIComponent(id)}`);
  }
});

test("keyboard search, arrows, Escape and focus restoration work on module and standalone pages", async ({ page }) => {
  const writes = recordWrites(page);
  await page.goto("/settings");
  const trigger = page.getByRole("button", { name: "Open command palette" });
  // The server-rendered trigger is disabled until the shortcut is installed.
  // Focusing it earlier is a no-op, leaving Escape with no trigger to restore.
  await expect(trigger).toBeEnabled();
  await trigger.focus();
  await expect(trigger).toBeFocused();
  await open(page);
  const initial = await query(page).getAttribute("aria-activedescendant");
  expect(initial).toBeTruthy();
  await query(page).press("ArrowDown");
  await expect(query(page)).not.toHaveAttribute("aria-activedescendant", initial!);
  await query(page).press("Tab");
  await expect(palette(page).getByRole("button", { name: "Close command palette" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(palette(page)).not.toBeVisible();
  await expect(trigger).toBeFocused();
  for (const route of ["/runtime", "/fm/coverage"]) {
    await page.goto(route);
    await open(page, "Meta+k");
    await query(page).fill("settings");
    await expect(palette(page).getByRole("option", { name: /Open Settings/ })).toBeVisible();
    await query(page).press("Enter");
    await expect(page).toHaveURL(/\/settings$/);
  }
  expect(writes).toEqual([]);
});

test("touch opener is usable and spectrum opens without starting a session", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const writes = recordWrites(page);
  await page.goto("/settings");
  const opener = page.getByRole("button", { name: "Open command palette" });
  await expect(opener).toBeInViewport({ ratio: 0.99 });
  expect((await opener.boundingBox())!.width).toBeGreaterThanOrEqual(40);
  await opener.click();
  await expect(palette(page)).toBeInViewport({ ratio: 0.99 });
  await query(page).fill("spectrum");
  await palette(page).getByRole("option", { name: /Open spectrum/ }).click();
  await expect(page).toHaveURL(/\/fm$/);
  await expect(page.getByRole("separator", { name: "Resize spectrum dock" })).toBeVisible();
  expect(writes).toEqual([]);
});

test("FM catalog and browser presets are discoverable without tuning while typing", async ({ page, request }) => {
  const writes = recordWrites(page);
  await page.goto("/settings");
  await open(page);
  await query(page).fill("radio nervion bilbao");
  await expect(palette(page).getByRole("option", { name: /Radio Nervion.*88 MHz.*Bilbao/ })).toBeVisible();
  await query(page).fill("quartz fm preset");
  await expect(palette(page).getByRole("option", { name: /Quartz FM Preset.*101.9 MHz/ })).toBeVisible();
  expect(writes).toEqual([]);
  expect((await (await request.get(sessions)).json()).sessions).toEqual([]);
  await query(page).press("Enter");
  await expect(page.getByRole("region", { name: "Active receiver" })).toContainText("Quartz FM Preset");
});

test("FM handover cancellation preserves PMR; confirmation, mute and stop use the real receiver", async ({ page, request }) => {
  const response = await request.post(sessions, { data: pmr });
  await expect(response).toBeOK();
  const { id } = await response.json();
  const writes = recordWrites(page);
  await page.goto("/settings");
  const bar = page.getByRole("region", { name: "Active receiver" });
  await expect(bar).toContainText("446.00625 MHz");
  const opener = page.getByRole("button", { name: "Open command palette" });
  for (const accept of [false, true]) {
    await expect(opener).toBeEnabled();
    await opener.focus();
    await expect(opener).toBeFocused();
    await open(page);
    await query(page).fill("99,9");
    await expect(palette(page).getByRole("option", { name: /Tune 99.9 MHz/ })).toBeVisible();
    expect(writes).toEqual([]);
    await query(page).press("Enter");
    const confirm = page.getByRole("dialog", { name: "Switch receiver?" });
    await expect(confirm).toContainText("current PMR session");
    await page.keyboard.press("Control+k");
    await expect(confirm).toBeVisible();
    await expect(palette(page)).not.toBeVisible();
    await confirm.getByRole("button", { name: accept ? "Switch to FM" : "Cancel" }).click();
    if (!accept) {
      await expect(confirm).not.toBeVisible();
      await expect(opener).toBeFocused();
      expect((await (await request.get(sessions)).json()).sessions[0].id).toBe(id);
      expect(writes).toEqual([]);
    }
  }
  await expect(bar).toContainText("99.9 MHz");
  await expect(bar.getByRole("group", { name: "FM replay" })).toBeVisible();
  await bar.getByRole("button", { name: "Pause replay" }).click();
  for (const [command, muted] of [["Mute receiver", true], ["Unmute receiver", false]] as const) {
    await open(page);
    await query(page).fill(command);
    await palette(page).getByRole("option", { name: new RegExp(`^${command}`) }).click();
    // On FM the output gain, not the underlying media element, controls mute.
    await expect(bar.getByRole("button", { name: muted ? "Unmute receiver" : "Mute receiver", exact: true })).toBeVisible();
    await expect(bar.getByRole("button", { name: "Play replay" })).toBeVisible();
  }
  await open(page);
  await query(page).fill("stop receiver");
  await query(page).press("Enter");
  await expect(bar).not.toBeVisible();
  expect(writes).toEqual(["POST", "DELETE"]);
});

test("channel selection tunes by ID and guards replacement within the same module", async ({ page, request }) => {
  await page.goto("/pmr?channel=pmr446-1");
  expect((await (await request.get(sessions)).json()).sessions).toEqual([]);
  await open(page);
  await query(page).fill("pmr ch1");
  await palette(page).getByRole("option", { name: /CH1.*446\.00625 MHz/ }).click();
  await expect(page.getByRole("region", { name: "Active receiver" })).toContainText("446.00625 MHz");
  const [original] = (await (await request.get(sessions)).json()).sessions;
  await open(page);
  await query(page).fill("pmr ch2");
  await palette(page).getByRole("option", { name: /CH2.*446\.01875 MHz/ }).click();
  const confirm = page.getByRole("dialog", { name: "Switch receiver?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  expect((await (await request.get(sessions)).json()).sessions[0].id).toBe(original.id);
  await open(page);
  await query(page).fill("pmr ch2");
  await palette(page).getByRole("option", { name: /CH2.*446\.01875 MHz/ }).click();
  await expect(confirm).toContainText("Tuning a new PMR channel");
  await confirm.getByRole("button", { name: "Retune PMR" }).click();
  await expect(page.getByRole("region", { name: "Active receiver" })).toContainText("446.01875 MHz");
});

for (const [module, label, frequency] of [
  ["airband", "Quartz tower", "123.425"], ["maritime", "Quartz harbour", "157.325"],
] as const) {
  test(`palette finds and tunes the ${module} preset saved in the channel editor`, async ({ page, request }) => {
    await page.goto(`/${module}`);
    await page.getByLabel(`${module} manual frequency`, { exact: false }).fill(frequency.replace(".", ","));
    await page.getByLabel(`${module} preset label`, { exact: false }).fill(label);
    await page.getByLabel(`${module} preset notes`, { exact: false }).fill("Lighthouse test");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const key = `hackrf-webui.${module}-presets.v1`;
    await expect.poll(() => page.evaluate((k) => localStorage.getItem(k), key)).toContain(label);
    const [saved] = await page.evaluate((k) => JSON.parse(localStorage.getItem(k)!), key);
    await page.locator('nav a[href="/settings"]').click();
    await expect(page).toHaveURL(/settings$/);
    const writes = recordWrites(page);
    await open(page);
    for (const term of [label, "lighthouse test", frequency.replace(".", ",")]) {
      await query(page).fill(term);
      await expect(palette(page).getByRole("option", { name: new RegExp(`${label}.*${frequency} MHz.*${module} preset`, "i") })).toBeVisible();
    }
    expect(writes).toEqual([]);
    await palette(page).getByRole("option", { name: new RegExp(label) }).click();
    await expect(page.getByRole("region", { name: "Active receiver" })).toContainText(label);
    await expect.poll(async () => (await (await request.get(sessions)).json()).sessions[0]?.activeChannel)
      .toMatchObject({ id: saved.id, bandId: "saved", freqMhz: Number(frequency), label, notes: "Lighthouse test" });
    expect(writes).toEqual(["POST"]);
  });
}

test("one corrupt preset list does not hide other modules or offer invalid frequencies", async ({ page }) => {
  await page.goto("/settings");
  await page.evaluate(() => {
    localStorage.setItem("hackrf-webui.custom-stations.v1", "not json");
    localStorage.setItem("hackrf-webui.airband-presets.v1", JSON.stringify({ label: "broken" }));
    localStorage.setItem("hackrf-webui.maritime-presets.v1", JSON.stringify([
      null, { id: "bad", label: "Quartz bad", freqMhz: 99.9 }, { id: "valid", label: "Quartz valid", freqMhz: 162.55 },
    ]));
  });
  await open(page);
  await query(page).fill("quartz");
  await expect(palette(page).getByRole("option", { name: /Quartz valid/ })).toBeVisible();
  await expect(palette(page).getByRole("option", { name: /Quartz bad/ })).toHaveCount(0);
});

test("capture search queries read-only metadata and transcript text, then navigates by exact ID", async ({ page }) => {
  const sqlite = new Database(path.join(process.cwd(), ".hermes", "e2e", "app.sqlite"), { fileMustExist: true });
  const id = "palette-capture-test";
  sqlite.pragma("foreign_keys = ON");
  try {
    sqlite.prepare(`INSERT INTO capture_sessions (id, module, reason, status, started_at_ms, created_at_ms, updated_at_ms, metadata_json)
      VALUES (?, 'pmr', 'activity', 'completed', 10, 10, 10, ?)`).run(id, JSON.stringify({ label: "Quartz test capture" }));
    sqlite.prepare(`INSERT INTO capture_transcripts (id, capture_session_id, engine, text, created_at_ms)
      VALUES (?, ?, 'test', 'silver synthetic beacon', 10)`).run(`${id}-transcript`, id);
    const searches: string[] = [];
    page.on("request", (req) => {
      const url = new URL(req.url());
      if (url.pathname === search) {
        expect(req.method()).toBe("GET");
        searches.push(url.searchParams.get("q") ?? "");
      }
      if (url.pathname === "/api/sigint/captures") searches.push("SIGINT listing");
    });
    const writes = recordWrites(page);
    await page.goto("/settings");
    await open(page);
    await query(page).fill("quartz");
    await query(page).fill("quartz test capture");
    await expect(palette(page).getByRole("option", { name: /Quartz test capture/ })).toBeVisible();
    expect(searches).toEqual(["quartz test capture"]);
    await query(page).fill("silver synthetic beacon");
    await expect(palette(page).getByRole("option", { name: /Quartz test capture/ })).toBeVisible();
    expect(searches).toEqual(["quartz test capture", "silver synthetic beacon"]);
    const response = await page.request.get(`${search}?q=quartz%20test%20capture&country=..%2F..%2Fprivate`);
    await expect(response).toBeOK();
    expect(response.headers()["cache-control"]).toBe("no-store");
    const { stations, captures } = await response.json();
    expect(stations).toEqual([]);
    expect(captures).toEqual([{ id, label: "Quartz test capture", module: "pmr", freqMhz: null }]);
    expect(sqlite.prepare("SELECT id FROM analysis_jobs WHERE capture_session_id = ?").all(id)).toEqual([]);
    await query(page).press("Enter");
    await expect(page).toHaveURL(`/sigint?capture=${id}`);
    await expect(page.getByTestId("sigint-evidence-detail").getByRole("heading", { name: "Quartz test capture" })).toBeVisible();
    expect(writes).toEqual([]);
  } finally {
    sqlite.prepare("DELETE FROM capture_sessions WHERE id = ?").run(id);
    sqlite.close();
  }
});
