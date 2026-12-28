import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { emptySigintFilterOptions } from "../../src/lib/sigint-filters";
import { encodeWavPcm16 } from "../../src/lib/fm-replay";

test.beforeEach(async ({ context, baseURL }) => {
  await context.route(/^https?:\/\//, (route) => new URL(route.request().url()).origin === baseURL ? route.fallback() : route.abort());
  await context.addInitScript(() => {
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

test("FM explorer uses the live session, persists partial history and resumes audio at the origin", async ({ page, request }, info) => {
  await page.goto("/fm");
  const dial = page.getByLabel("Dial frequency in MHz");
  await expect(dial).toHaveValue("88.00");
  // An off-grid dial target near a fixed simulator signal must not be a catalog entry.
  const history = async () => (await request.get("/api/fm/history?site=city%3Aes-bilbao")).json();
  const known = new Set((await history()).stations.map((s: { freqHz: number }) => s.freqHz));
  let hz = 99_900_001;
  while (known.has(hz)) hz++;
  expect(hz).toBeLessThan(99_910_000);
  const target = String(hz / 1e6);
  await dial.fill(target);
  await expect(dial).toHaveValue(target);
  await page.getByRole("button", { name: "Tune dial" }).click();
  const bar = page.getByRole("region", { name: "Active receiver" });
  const audio = () => bar.locator("audio").evaluate((el: HTMLAudioElement) => el.currentTime);
  await expect.poll(audio).toBeGreaterThan(0.1);
  const current = async () => (await (await request.get(endpoint)).json()).sessions[0];
  const original = await current();
  expect(original.site?.key).toBe("city:es-bilbao");
  await expect.poll(async () => (await history()).stations.some((s: {freqHz: number}) => s.freqHz === hz)).toBe(true);
  expect(original.activeStation.id).toBe(`dial:${hz}`);
  await expect(page.getByText("manual", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("region", { name: "Reception history" })).toContainText("Best est. SNR", { timeout: 9500 });
  await page.getByRole("button", { name: "FM band explorer" }).click();
  const panel = page.getByRole("dialog", { name: "FM band explorer" });
  await panel.getByRole("button", { name: "Start FM survey" }).click();
  await expect(panel.getByRole("progressbar")).toHaveAttribute("max", "21");
  const running = await current();
  expect(running.audioAvailable).toBe(false);
  expect(running.rds).toBeNull();
  expect(running.activeStation).toEqual(original.activeStation);
  await expect.poll(async () => (await current()).scan?.index).toBeGreaterThan(1);
  await page.screenshot({ path: info.outputPath("sweep.png") });
  await page.keyboard.press("Escape");
  await expect(dial).toBeDisabled();
  await expect(page.getByLabel("FM stations", { exact: true }).getByRole("button", { name: /^Listen to/ }).first()).toBeDisabled();
  await page.getByRole("button", { name: "Cancel FM survey" }).click();
  await expect(dial).toBeEnabled();
  const restored = await current();
  expect(restored).toMatchObject({ id: original.id, streamId: original.streamId, activeStation: original.activeStation, scan: null, audioAvailable: true });
  await expect.poll(audio).toBeGreaterThan(0.1);
  const saved = await history();
  expect(saved.simulated).toBe(true);
  expect(saved.scans[0]).toMatchObject({ id: running.scan.id, status: "cancelled", results: [] });
  expect((await (await request.get("/api/fm/history?site=city%3Aelsewhere")).json()).scans).toEqual([]);
  await page.getByRole("button", { name: "FM band explorer" }).click();
  await expect(panel.getByText(/^Partial · Cancelled ·/)).toBeVisible();
  await page.keyboard.press("Escape");
  await bar.getByRole("button", { name: "Stop receiver" }).click();
  await expect(bar).toHaveCount(0);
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

const activeBar = { name: "Active receiver" };

test("audio settings fit at 360px and remember each receiver module", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.addInitScript(() => {
    Reflect.deleteProperty(HTMLMediaElement.prototype, "setSinkId");
    Reflect.deleteProperty(AudioContext.prototype, "setSinkId");
    Reflect.deleteProperty(window, "AudioContext");
    Reflect.deleteProperty(Navigator.prototype, "mediaSession");
    Reflect.deleteProperty(window, "AudioWorkletNode");
  });
  await page.goto("/pmr");
  const bar = page.getByRole("region", activeBar);
  const volume = bar.getByRole("slider", { name: "Receiver volume" });
  const settings = bar.getByRole("button", { name: "Audio settings" });
  await page.getByRole("button", { name: "Listen to CH1", exact: true }).click();
  await expect(page).toHaveTitle(/CH1.*HackRF WebUI/);
  await volume.fill("0.42");
  await settings.click();
  const audio = bar.getByRole("group", { name: "Receiver audio settings" });
  const box = (await audio.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(360);
  await expect(audio).toContainText("Output selection unavailable");
  await expect(audio).toContainText("System media controls unavailable");
  await expect(audio.getByLabel("Equalizer")).toBeDisabled();
  await expect(audio).toContainText("Equalizer unavailable");
  await bar.getByRole("button", { name: "Stop receiver" }).click();
  await expect(page).toHaveTitle("HackRF WebUI");
  await page.goto("/fm");
  await page.getByRole("button", { name: "Show Filters" }).click();
  await page.getByRole("button", { name: /add preset/i }).click();
  await page.getByLabel("FM preset frequency").fill("99.9");
  await page.getByLabel("Tune FM frequency").click();
  await page.keyboard.press("Escape");
  await expect(volume).toHaveValue("1");
  await volume.fill("0.7");
  await bar.getByRole("button", { name: "Stop receiver" }).click();
  await page.goto("/pmr");
  await page.getByRole("button", { name: "Listen to CH1", exact: true }).click();
  await expect(volume).toHaveValue("0.42");
});

const listeningPrefsKey = "hackrf-webui.receiver-audio.v1";

test("editing FM volume preserves another tab's FM mute and PMR preferences after reload", async ({ page, context }) => {
  const initial = { fm: { volume: 0.8, muted: false, eq: "flat" }, pmr: { volume: 0.9, muted: false, eq: "flat" } };
  await page.addInitScript(({ key, initial }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(initial));
  }, { key: listeningPrefsKey, initial });
  await page.goto("/pmr");
  await page.getByRole("button", { name: "Listen to CH1", exact: true }).click();
  const other = await context.newPage();
  await other.goto("/fm");
  const bar = page.getByRole("region", activeBar);
  const otherBar = other.getByRole("region", activeBar);
  const volume = bar.getByRole("slider", { name: "Receiver volume" });
  const otherVolume = otherBar.getByRole("slider", { name: "Receiver volume" });
  await expect(volume).toHaveValue("0.9");
  await expect(otherVolume).toHaveValue("0.9");
  await volume.fill("0.63");
  await bar.getByRole("button", { name: "Stop receiver" }).click();
  await expect(otherBar).toHaveCount(0);

  await page.locator('nav a[href="/fm"]').click();
  await page.getByRole("textbox", { name: "Dial frequency in MHz" }).fill("99.9");
  await page.getByRole("button", { name: "Tune dial" }).click();
  for (const tabBar of [bar, otherBar]) {
    await expect(tabBar).toContainText("99.9 MHz");
    await expect(tabBar.getByRole("slider", { name: "Receiver volume" })).toHaveValue("0.8");
    await expect(tabBar.getByRole("button", { name: "Mute receiver", exact: true })).toBeVisible();
  }
  await bar.getByRole("button", { name: "Mute receiver", exact: true }).click();
  await expect(bar.getByRole("button", { name: "Unmute receiver", exact: true })).toBeVisible();
  await otherVolume.fill("0.42");
  const stored = () => other.evaluate((key) => JSON.parse(localStorage.getItem(key)!), listeningPrefsKey);
  expect(await stored()).toEqual({
    fm: { ...initial.fm, volume: 0.42, muted: true }, pmr: { ...initial.pmr, volume: 0.63 },
  });

  await other.reload();
  await expect(otherVolume).toHaveValue("0.42");
  await expect(otherBar.getByRole("button", { name: "Unmute receiver", exact: true })).toBeVisible();
  await otherBar.getByRole("button", { name: "Stop receiver" }).click();
  await other.locator('nav a[href="/pmr"]').click();
  await other.getByRole("button", { name: "Listen to CH1", exact: true }).click();
  await expect(otherVolume).toHaveValue("0.63");
});

for (const blocked of ["getItem", "setItem"] as const) {
  test(`receiver audio edits stay local when storage ${blocked} is blocked`, async ({ page }) => {
    await page.addInitScript(({ key, blocked }) => {
      if (blocked === "getItem") {
        const getItem = Storage.prototype.getItem;
        Storage.prototype.getItem = function (name) {
          if (name === key) throw new DOMException("Storage is unavailable", "SecurityError");
          return getItem.call(this, name);
        };
      } else {
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (name === key) throw new DOMException("Storage is unavailable", "QuotaExceededError");
          return setItem.call(this, name, value);
        };
      }
    }, { key: listeningPrefsKey, blocked });
    await page.goto("/pmr");
    await page.getByRole("button", { name: "Listen to CH1", exact: true }).click();
    const bar = page.getByRole("region", activeBar);
    const receiver = bar.locator("audio[src]");
    await expect(receiver).toHaveJSProperty("muted", false);
    await bar.getByRole("button", { name: "Mute receiver", exact: true }).click();
    await bar.getByRole("slider", { name: "Receiver volume" }).fill("0.42");
    await expect(receiver).toHaveJSProperty("volume", 0.42);
    await expect(receiver).toHaveJSProperty("muted", true);
    await bar.getByRole("button", { name: "Unmute receiver", exact: true }).click();
    await expect(receiver).toHaveJSProperty("muted", false);
    await expect(receiver).toHaveJSProperty("volume", 0.42);
  });
}

async function failListeningStorageOnDemand(page: Page) {
  await page.addInitScript((key) => {
    let blocked: "getItem" | "setItem" | null = null;
    window.addEventListener("test-listening-storage", (event) => { blocked = (event as CustomEvent<typeof blocked>).detail; });
    const { getItem, setItem } = Storage.prototype;
    Storage.prototype.getItem = function (name) {
      if (name === key && blocked === "getItem") throw new DOMException("Storage is unavailable", "SecurityError");
      return getItem.call(this, name);
    };
    Storage.prototype.setItem = function (name, value) {
      if (name === key && blocked === "setItem") throw new DOMException("Storage is unavailable", "QuotaExceededError");
      return setItem.call(this, name, value);
    };
  }, listeningPrefsKey);
  return (blocked: "getItem" | "setItem" | null) => page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent("test-listening-storage", { detail }));
  }, blocked);
}

const storedListeningPreferences = (page: Page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "null"), listeningPrefsKey);

async function tuneListeningTestFm(page: Page) {
  // Wait for the Bilbao catalog to initialize the controlled dial. Its first
  // station can otherwise replace the selection mid-fill (e.g. 88.0099.9).
  const dial = page.getByRole("textbox", { name: "Dial frequency in MHz" });
  await expect(dial).toHaveValue("88.00");
  await dial.fill("99.9");
  await expect(dial).toHaveValue("99.9");
  await page.getByRole("button", { name: "Tune dial" }).click();
  await expect(page.getByRole("region", activeBar)).toContainText("99.9 MHz");
}

test("FM stays muted when setItem recovers before a volume edit", async ({ page }) => {
  const block = await failListeningStorageOnDemand(page);
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, "AudioWorkletNode");
    Reflect.deleteProperty(window, "MediaSource");
  });
  const wav = Buffer.from(encodeWavPcm16([Int16Array.from({ length: 240_000 }, (_, i) => Math.round(6000 * Math.sin(i / 4)))], 8000));
  await page.route("**/api/radio/sessions/*/audio*", (route) => route.fulfill({ contentType: "audio/wav", body: wav }));
  await page.goto("/fm");
  await tuneListeningTestFm(page);
  const bar = page.getByRole("region", activeBar);
  const player = bar.locator("audio[src]");
  const volume = bar.getByRole("slider", { name: "Receiver volume" });
  const mute = bar.getByRole("button", { name: "Mute receiver", exact: true });
  const unmute = bar.getByRole("button", { name: "Unmute receiver", exact: true });
  const mediaState = () => page.evaluate(() => navigator.mediaSession.playbackState);

  await expect.poll(() => player.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(0.1);
  await expect(player).toHaveJSProperty("muted", false);
  await expect.poll(mediaState).toBe("playing");
  expect(await storedListeningPreferences(page)).toBeNull();

  await block("setItem");
  await mute.click();
  await expect(unmute).toBeFocused();
  await expect(player).toHaveJSProperty("muted", true);
  await expect.poll(mediaState).toBe("paused");
  expect(await storedListeningPreferences(page)).toBeNull();

  await block(null);
  await volume.focus();
  await volume.fill("0.42");
  await expect(player).toHaveJSProperty("volume", 0.42);
  await expect(player, "changing volume must not reopen the audio output").toHaveJSProperty("muted", true);
  await expect(volume).toBeFocused();
  await expect.poll(mediaState).toBe("paused");
  expect(await storedListeningPreferences(page)).toEqual({ fm: { volume: 0.42, muted: true, eq: "flat" } });

  await unmute.click();
  await expect(player).toHaveJSProperty("muted", false);
  await expect(player).toHaveJSProperty("volume", 0.42);
  await expect.poll(mediaState).toBe("playing");
  expect(await storedListeningPreferences(page)).toEqual({ fm: { volume: 0.42, muted: false, eq: "flat" } });
});

test("receiver keeps cached audio during getItem failure and merges pending volume on recovery", async ({ page, context }) => {
  const block = await failListeningStorageOnDemand(page);
  await page.goto("/pmr");
  await page.getByRole("button", { name: "Listen to CH1", exact: true }).click();
  const bar = page.getByRole("region", activeBar);
  const volume = bar.getByRole("slider", { name: "Receiver volume" });
  const eq = bar.getByLabel("Equalizer");
  const unmute = bar.getByRole("button", { name: "Unmute receiver", exact: true });
  await bar.getByRole("button", { name: "Audio settings" }).click();
  await volume.fill("0.74");
  await eq.selectOption("voice");
  await bar.getByRole("button", { name: "Mute receiver", exact: true }).click();

  const peer = await context.newPage();
  await peer.goto("/pmr");
  const remote = peer.getByRole("region", activeBar);
  await remote.getByRole("button", { name: "Audio settings" }).click();
  await remote.getByLabel("Equalizer").selectOption("music");
  const persisted = { pmr: { volume: 0.74, muted: true, eq: "music" } };
  expect(await storedListeningPreferences(peer)).toEqual(persisted);

  await block("getItem");
  await volume.fill("0.42");
  await expect(volume).toHaveValue("0.42");
  await expect(eq).toHaveValue("voice");
  await expect(unmute).toBeVisible();
  expect(await storedListeningPreferences(peer), "a failed read must not overwrite newer storage").toEqual(persisted);

  await block(null);
  await unmute.click();
  expect(await storedListeningPreferences(peer)).toEqual({ pmr: { volume: 0.42, muted: false, eq: "music" } });
  await expect(volume).toHaveValue("0.42");
  await expect(eq).toHaveValue("music");
});

test("recovering receiver storage flushes pending edits across modules without replaying saved patches", async ({ page, context }) => {
  const block = await failListeningStorageOnDemand(page);
  await page.goto("/pmr");
  await page.getByRole("button", { name: "Listen to CH1", exact: true }).click();
  const bar = page.getByRole("region", activeBar);
  const volume = bar.getByRole("slider", { name: "Receiver volume" });
  const eq = bar.getByLabel("Equalizer");
  await volume.fill("0.9");
  await bar.getByRole("button", { name: "Audio settings" }).click();
  await expect(eq).toHaveValue("flat");

  const peer = await context.newPage();
  await peer.goto("/pmr");
  const remote = peer.getByRole("region", activeBar);
  const remoteVolume = remote.getByRole("slider", { name: "Receiver volume" });
  const remoteSettings = remote.getByRole("button", { name: "Audio settings" });
  await remoteSettings.click();
  await remote.getByLabel("Equalizer").selectOption("voice");
  expect(await storedListeningPreferences(peer)).toEqual({ pmr: { volume: 0.9, muted: false, eq: "voice" } });

  await block("setItem");
  await volume.fill("0.63");
  await expect(volume).toHaveValue("0.63");
  await expect.soft(eq, "a failed write must still use the successful fresh read").toHaveValue("voice", { timeout: 1000 });
  await remote.getByRole("button", { name: "Mute receiver", exact: true }).click();
  expect(await storedListeningPreferences(peer)).toEqual({ pmr: { volume: 0.9, muted: true, eq: "voice" } });
  await bar.getByRole("button", { name: "Stop receiver" }).click();
  await expect(remote).toHaveCount(0);

  await page.locator('nav a[href="/fm"]').click();
  await tuneListeningTestFm(page);
  await bar.getByRole("button", { name: "Audio settings" }).click();
  await eq.selectOption("music");
  await expect(eq).toHaveValue("music");
  await expect(remote).toContainText("99.9 MHz");
  await remoteVolume.fill("0.8");
  expect(await storedListeningPreferences(peer)).toEqual({
    fm: { volume: 0.8, muted: false, eq: "flat" }, pmr: { volume: 0.9, muted: true, eq: "voice" },
  });

  await block(null);
  await bar.getByRole("button", { name: "Mute receiver", exact: true }).click();
  expect(await storedListeningPreferences(peer)).toEqual({
    fm: { volume: 0.8, muted: true, eq: "music" }, pmr: { volume: 0.63, muted: true, eq: "voice" },
  });

  // Once saved, the old PMR volume is no longer a local edit to retry.
  await remote.getByRole("button", { name: "Stop receiver" }).click();
  await expect(bar).toHaveCount(0);
  await peer.getByRole("button", { name: "Listen to CH1", exact: true }).click();
  await remoteVolume.fill("0.53");
  await expect(bar).toContainText("446.00625 MHz");
  await bar.getByRole("button", { name: "Unmute receiver", exact: true }).click();
  expect(await storedListeningPreferences(peer)).toEqual({
    fm: { volume: 0.8, muted: true, eq: "music" }, pmr: { volume: 0.53, muted: false, eq: "voice" },
  });

  await page.reload();
  await expect(volume).toHaveValue("0.53");
  await expect(bar.getByRole("button", { name: "Mute receiver", exact: true })).toBeVisible();
});

test("autoplay refusal leaves an explicit local resume without replacing the RF session", async ({ page, request }) => {
  await page.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play;
    let rejectOnce = true;
    HTMLMediaElement.prototype.play = function () {
      if (rejectOnce && this.closest(".rx-bar")) {
        rejectOnce = false;
        return Promise.reject(new DOMException("Autoplay was blocked", "NotAllowedError"));
      }
      return play.call(this);
    };
  });
  await page.goto("/fm");
  await page.getByRole("button", { name: /add preset/i }).click();
  await page.getByLabel("FM preset frequency").fill("99.9");
  await page.getByLabel("Tune FM frequency").click();
  const bar = page.getByRole("region", activeBar);
  await expect(bar).toContainText("99.9 MHz");
  const [{ id }] = (await (await request.get(endpoint)).json()).sessions;
  await bar.getByRole("button", { name: "Resume receiver audio" }).click();
  await expect(bar.getByRole("group", { name: "FM replay" })).toBeVisible();
  await expect(bar.locator("audio")).toHaveCount(1);
  expect((await (await request.get(endpoint)).json()).sessions[0].id).toBe(id);
});

test("media keys control local listening and output selection uses the supported device API", async ({ page }) => {
  await page.addInitScript(() => {
    const handlers = new Map<string, () => void>();
    const nativeSession = navigator.mediaSession;
    nativeSession.setActionHandler = (action, handler) => {
      if (handler) handlers.set(action, () => handler({ action }));
      else handlers.delete(action);
    };
    window.addEventListener("test-media-action", (event) => handlers.get((event as CustomEvent<string>).detail)?.());
    Object.defineProperty(navigator.mediaDevices, "selectAudioOutput", { configurable: true, value: async () => ({ deviceId: "fixture-sink" }) });
    HTMLMediaElement.prototype.setSinkId = async function (id) {
      if (id === "rejected-sink") throw new DOMException("Unavailable", "NotFoundError");
      this.dataset.testSink = id;
    };
  });
  await page.goto("/pmr");
  await page.getByRole("button", { name: "Listen to CH1", exact: true }).click();
  const bar = page.getByRole("region", activeBar);
  const receiver = bar.locator("audio[src]");
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toContain("CH1");
  const mediaKey = (action: string) => page.evaluate((detail) => window.dispatchEvent(new CustomEvent("test-media-action", { detail })), action);
  await mediaKey("pause");
  await expect(receiver).toHaveJSProperty("muted", true);
  await mediaKey("play");
  await expect(receiver).toHaveJSProperty("muted", false);
  await bar.getByRole("button", { name: "Audio settings" }).click();
  await bar.getByRole("button", { name: "Choose audio output" }).click();
  await expect(receiver).toHaveAttribute("data-test-sink", "fixture-sink");
  await bar.getByRole("button", { name: "Use system default" }).click();
  await expect(receiver).toHaveAttribute("data-test-sink", "");
  await page.evaluate(() => Object.defineProperty(navigator.mediaDevices, "selectAudioOutput", {
    configurable: true, value: async () => ({ deviceId: "rejected-sink" }),
  }));
  await bar.getByRole("button", { name: "Choose audio output" }).click();
  await expect(bar.getByRole("status").filter({ hasText: "Could not switch audio output" })).toBeVisible();
  await expect(receiver).toHaveAttribute("data-test-sink", "");
});

test("a SIGINT clip also ducks the receiver listening in another tab", async ({ page, context }) => {
  const clipTab = await context.newPage();
  await mockSigintClip(clipTab);
  await page.goto("/pmr");
  await page.getByRole("button", { name: "Listen to CH1", exact: true }).click();
  const receiver = page.getByRole("region", activeBar).locator("audio[src]");
  await expect(receiver).toHaveJSProperty("volume", 1);
  await clipTab.goto("/sigint");
  const clip = clipTab.locator('audio[controls][src^="blob:"]');
  await clipTab.getByText("Test clip audio", { exact: false }).first().click();
  await clip.evaluate((el: HTMLAudioElement) => el.play());
  await expect(receiver).toHaveJSProperty("volume", 0.25);
  await clipTab.close();
  await expect(receiver).toHaveJSProperty("volume", 1);
});

async function mockSigintClip(page: Page) {
  const id = "audio-controls-fixture";
  const wav = Buffer.from(encodeWavPcm16([Int16Array.from({ length: 64_000 }, (_, i) => Math.round(6000 * Math.sin(i / 4)))], 8000));
  const item = {
    id, module: "pmr", label: "Test clip audio", freqMhz: 446.00625, mode: "manual",
    reason: "activity", status: "completed", startedAt: "2026-08-11T00:00:00.000Z",
    endedAt: "2026-08-11T00:00:08.000Z", durationMs: 8000, reviewStatus: "pending", reviewPriority: "normal",
    reviewNotes: "", audioCapture: { id: "fixture-wav", kind: "audio", format: "wav", relativePath: "clip.wav", url: `/fixtures/${id}.wav` },
    rawIqCapture: null, locationLabel: null, cityName: null, countryName: null, transcriptPreview: null, morseSummary: null,
    tagCount: 0, transcriptCount: 0, analysisJobCount: 0, rmsAvg: null, rmsPeak: null, rfPeak: null,
    squelch: 0.01, lna: 16, vga: 20, audioGain: 1, demodMode: "fm", deviceLabel: "HackRF Simulator",
    analysisSummary: { status: "none", confidence: null, updatedAt: null, rms: null, audioSeconds: null, voiceSeconds: null, topLabels: [] },
  };
  await page.route("**/api/sigint/captures?**", (route) => route.fulfill({ json: {
    items: [item], counts: { total: 1, pending: 1, withAudio: 1 }, pagination: { hasMore: false }, filterOptions: emptySigintFilterOptions(),
  } }));
  await page.route(`**/api/sigint/captures/${id}`, (route) => route.fulfill({ json: {
    ...item, tags: [], transcripts: [], analysisJobs: [],
  } }));
  await page.route(`**/fixtures/${id}.wav`, (route) => route.fulfill({ contentType: "audio/wav", body: wav }));
  return wav;
}

test("playing SIGINT ducks RX only while the original WAV is playing", async ({ page }) => {
  const wav = await mockSigintClip(page);
  await page.goto("/pmr");
  await page.getByRole("button", { name: "Listen to CH1", exact: true }).click();
  const bar = page.getByRole("region", activeBar);
  const volume = bar.getByRole("slider", { name: "Receiver volume" });
  const receiver = bar.locator("audio[src]");
  await volume.fill("0.8");
  await expect(receiver).toHaveJSProperty("volume", 0.8);
  await page.locator('nav a[href="/sigint"]').click();
  const clip = page.locator('audio[controls][src^="blob:"]');
  const play = () => clip.evaluate((el: HTMLAudioElement) => el.play());
  await expect(clip).toHaveJSProperty("paused", true);
  await expect(receiver).toHaveJSProperty("volume", 0.8);
  await play();
  await expect.poll(() => receiver.evaluate((el: HTMLAudioElement) => el.volume)).toBeCloseTo(0.2);
  await volume.fill("0.4");
  await expect.poll(() => receiver.evaluate((el: HTMLAudioElement) => el.volume)).toBeCloseTo(0.1);
  await clip.evaluate((el: HTMLAudioElement) => el.pause());
  await expect(receiver).toHaveJSProperty("volume", 0.4);
  await play();
  await expect.poll(() => receiver.evaluate((el: HTMLAudioElement) => el.volume)).toBeCloseTo(0.1);
  await clip.evaluate((el: HTMLAudioElement) => { el.currentTime = el.duration; });
  await expect(clip).toHaveJSProperty("ended", true);
  await expect(receiver).toHaveJSProperty("volume", 0.4);
  await clip.evaluate((el: HTMLAudioElement) => { el.currentTime = 0; });
  await play();
  await expect.poll(() => receiver.evaluate((el: HTMLAudioElement) => el.volume)).toBeCloseTo(0.1);
  await clip.dispatchEvent("error");
  await expect(receiver).toHaveJSProperty("volume", 0.4);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download WAV" }).click()]);
  expect(await readFile(await download.path())).toEqual(wav);
  await clip.evaluate((el: HTMLAudioElement) => el.pause());
  await play();
  await expect.poll(() => receiver.evaluate((el: HTMLAudioElement) => el.volume)).toBeCloseTo(0.1);
  await bar.getByRole("button", { name: "Mute receiver", exact: true }).click();
  await page.locator('nav a[href="/settings"]').click();
  await expect(page).toHaveURL(/settings$/);
  await expect(clip).toHaveCount(0);
  await expect(receiver).toHaveJSProperty("volume", 0.4);
  await expect(receiver).toHaveJSProperty("muted", true);
});
