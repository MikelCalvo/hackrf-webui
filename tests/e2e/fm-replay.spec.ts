import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";

import { expect, test, type Page } from "@playwright/test";

const endpoint = "/api/radio/sessions";
const SOURCE_RATE = 8_000;
const CHIRP_START_HZ = 300;
const CHIRP_HZ_PER_SECOND = 20;

/** A rising tone, so the pitch that is heard says which second of the broadcast it is. */
function chirpWav(seconds: number, startHz = CHIRP_START_HZ): Buffer {
  const samples = SOURCE_RATE * seconds;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SOURCE_RATE, 24);
  wav.writeUInt32LE(SOURCE_RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index += 1) {
    const t = index / SOURCE_RATE;
    const phase = 2 * Math.PI * (startHz * t + (CHIRP_HZ_PER_SECOND / 2) * t * t);
    wav.writeInt16LE(Math.round(Math.sin(phase) * 0.5 * 32767), 44 + index * 2);
  }
  return wav;
}

const broadcastSecond = (hz: number) => (hz - CHIRP_START_HZ) / CHIRP_HZ_PER_SECOND;

function toneHz(samples: ArrayLike<number>, rate: number): number {
  let crossings = 0;
  for (let index = 1; index < samples.length; index += 1) {
    if ((samples[index - 1] < 0) !== (samples[index] < 0)) crossings += 1;
  }
  return (crossings * rate) / (2 * samples.length);
}

/** What reaches the speakers right now, and where the live broadcast is. */
async function heard(page: Page): Promise<{ second: number; rms: number; liveSecond: number }> {
  const sample = await page.evaluate(() => {
    const { tap, rate } = (window as unknown as { __speakers: { tap: AnalyserNode; rate: number } }).__speakers;
    const data = new Float32Array(tap.fftSize);
    tap.getFloatTimeDomainData(data);
    let crossings = 0;
    let power = 0;
    for (let index = 1; index < data.length; index += 1) {
      if ((data[index - 1] < 0) !== (data[index] < 0)) crossings += 1;
      power += data[index] * data[index];
    }
    return {
      hz: (crossings * rate) / (2 * data.length),
      rms: Math.sqrt(power / data.length),
      liveSecond: document.querySelector("audio")!.currentTime,
    };
  });
  return { second: broadcastSecond(sample.hz), rms: sample.rms, liveSecond: sample.liveSecond };
}

async function tuneFm(page: Page, freq: string): Promise<void> {
  if (!(await page.getByLabel("FM preset frequency").isVisible())) {
    await page.getByRole("button", { name: /add preset/i }).click();
  }
  await page.getByLabel("FM preset frequency").fill(freq);
  await page.getByLabel("Tune FM frequency").click();
}

test.beforeEach(async ({ context, baseURL, request }) => {
  await context.route(/^https?:\/\//, (route) => new URL(route.request().url()).origin === baseURL ? route.fallback() : route.abort());
  await context.addInitScript(() => {
    localStorage.setItem("hackrf-webui.location.v2", JSON.stringify({
      version: 2, configured: true, sourceMode: "catalog", gpsdFallbackMode: "catalog",
      catalogScope: { regionId: "europe", regionName: "Europe", countryId: "spain", countryCode: "ES",
        countryName: "Spain", cityId: "es-bilbao", cityName: "Bilbao", latitude: 43.26, longitude: -2.93 },
      mapPin: null, updatedAt: new Date().toISOString(),
    }));
    // Listen at the speakers: anything connected to the audio output is also analysed.
    const connect = AudioNode.prototype.connect as (this: AudioNode, ...args: unknown[]) => unknown;
    AudioNode.prototype.connect = function patched(this: AudioNode, ...args: unknown[]) {
      if (args[0] instanceof AudioDestinationNode) {
        const tap = this.context.createAnalyser();
        tap.fftSize = 8192;
        connect.call(this, tap);
        (window as unknown as Record<string, unknown>).__speakers = { tap, rate: this.context.sampleRate };
      }
      return connect.apply(this, args);
    } as typeof AudioNode.prototype.connect;
  });
  expect((await (await request.get("/api/hardware")).json()).product).toBe("HackRF Simulator");
  expect((await (await request.get(endpoint)).json()).sessions).toEqual([]);
});

test.afterEach(async ({ request }) => {
  if ((await (await request.get("/api/hardware")).json()).product !== "HackRF Simulator") return;
  for (const { id } of (await (await request.get(endpoint)).json()).sessions) {
    await request.delete(`${endpoint}/${id}`);
  }
});

test("FM replay rewinds, pauses, saves a clip and returns to live without touching the receiver", async ({ page, request }) => {
  test.setTimeout(150_000);
  // Encode the synthetic broadcast like the streaming pipeline, without a file-size header.
  const broadcast = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-ar", "48000", "-f", "mp3",
    "-b:a", "128k", "-flush_packets", "1", "pipe:1"], { input: chirpWav(100), maxBuffer: 2_000_000 });
  await page.route("**/api/radio/sessions/*/audio*", (route) =>
    route.fulfill({ status: 200, contentType: "audio/mpeg", body: broadcast }));
  await page.goto("/fm");
  await tuneFm(page, "99.9");

  const bar = page.getByRole("region", { name: "Active receiver" });
  await expect(bar).toContainText("99.9 MHz");
  const replay = bar.getByRole("group", { name: "FM replay" });
  const offset = replay.getByRole("status");
  const position = replay.getByRole("slider", { name: "Replay position" });
  const behind = async () => -Number(await position.inputValue());
  await expect(offset).toHaveText("LIVE");
  await expect(replay.getByRole("button", { name: "Go live" })).toBeDisabled();

  const [{ id: sessionId }] = (await (await request.get(endpoint)).json()).sessions;
  const receiverChanges: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes(endpoint) && req.method() !== "GET") receiverChanges.push(`${req.method()} ${req.url()}`);
  });

  // Live audio is audible and is the current moment of the broadcast.
  await expect.poll(async () => Number(await position.getAttribute("min")), { timeout: 40_000 }).toBeLessThanOrEqual(-13);
  const live = await heard(page);
  expect(live.rms).toBeGreaterThan(0.05);
  expect(Math.abs(live.second - live.liveSecond)).toBeLessThan(1.5);

  // Rewind: the listener hears what was broadcast ten seconds ago.
  await replay.getByRole("button", { name: "Back 10 seconds" }).click();
  await expect(offset).toHaveText("−0:10");
  await expect(replay.getByRole("button", { name: "Go live" })).toBeEnabled();
  await page.waitForTimeout(600);
  const rewound = await heard(page);
  expect(rewound.rms).toBeGreaterThan(0.05);
  expect(Math.abs(rewound.second - (rewound.liveSecond - 10))).toBeLessThan(1.5);

  // Pause: silence, while the broadcast keeps being buffered.
  await replay.getByRole("button", { name: "Pause replay" }).click();
  await expect(replay.getByRole("button", { name: "Play replay" })).toBeVisible();
  await page.waitForTimeout(400);
  const pausedAt = (await heard(page)).liveSecond - (await behind());
  expect((await heard(page)).rms).toBeLessThan(0.001);
  await expect(offset).toHaveText(/^−0:1[3-9]$/, { timeout: 15_000 });

  // Continue exactly where the pause happened.
  await replay.getByRole("button", { name: "Play replay" }).click();
  await page.waitForTimeout(600);
  const resumed = await heard(page);
  expect(resumed.rms).toBeGreaterThan(0.05);
  expect(resumed.second - pausedAt).toBeGreaterThan(-0.5);
  expect(resumed.second - pausedAt).toBeLessThan(2.5);

  // Forward skips ahead but stays in the past.
  const beforeSkip = await behind();
  await replay.getByRole("button", { name: "Forward 10 seconds" }).click();
  await expect.poll(behind).toBeCloseTo(beforeSkip - 10, 5);

  // Save from the current position up to live.
  const clipBehind = await behind();
  await replay.getByRole("button", { name: "Save clip" }).click();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    replay.getByRole("button", { name: /^From −0:\d\d to live/ }).click(),
  ]);
  const savedAtLive = (await heard(page)).liveSecond;
  expect(download.suggestedFilename()).toMatch(/^fm-99\.900MHz-\d{8}-\d{6}\.wav$/);
  const clip = await readFile(await download.path());
  expect(clip.toString("latin1", 0, 4)).toBe("RIFF");
  expect(clip.readUInt16LE(22)).toBe(1);
  expect(clip.readUInt16LE(34)).toBe(16);
  const clipRate = clip.readUInt32LE(24);
  const clipSamples = new Int16Array(clip.buffer, clip.byteOffset + 44, (clip.length - 44) / 2);
  expect(Math.abs(clipSamples.length / clipRate - clipBehind)).toBeLessThan(1.5);
  const edge = Math.round(clipRate * 0.2);
  expect(Math.abs(broadcastSecond(toneHz(clipSamples.subarray(0, edge), clipRate)) - (savedAtLive - clipBehind))).toBeLessThan(2);
  expect(Math.abs(broadcastSecond(toneHz(clipSamples.subarray(clipSamples.length - edge), clipRate)) - savedAtLive)).toBeLessThan(2);
  await expect(replay.getByText(/^Saved 0:\d\d clip$/)).toBeVisible();

  // Back to live.
  await replay.getByRole("button", { name: "Go live" }).click();
  await expect(offset).toHaveText("LIVE");
  await page.waitForTimeout(600);
  const returned = await heard(page);
  expect(Math.abs(returned.second - returned.liveSecond)).toBeLessThan(1.5);

  // Muting silences the speakers but not the buffer.
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "Search commands" }).fill("mute receiver");
  await page.getByRole("option", { name: /^Mute receiver/ }).click();
  await page.waitForTimeout(3_000);
  expect((await heard(page)).rms).toBeLessThan(0.001);
  await bar.getByRole("button", { name: "Unmute receiver", exact: true }).click();
  await position.fill("-2");
  await expect(offset).toHaveText("−0:02");
  await page.waitForTimeout(600);
  const duringMute = await heard(page);
  expect(duringMute.rms).toBeGreaterThan(0.05);
  expect(Math.abs(duringMute.second - (duringMute.liveSecond - 2))).toBeLessThan(1.5);

  // None of this retuned, restarted or replaced the receiver.
  expect(receiverChanges).toEqual([]);
  expect((await (await request.get(endpoint)).json()).sessions.map((item: { id: string }) => item.id)).toEqual([sessionId]);
  expect((await (await request.get("/api/hardware")).json()).activeStream?.freqHz).toBe(99_900_000);

  // A shorter buffer drops the oldest audio and is remembered. The oldest
  // samples must still be exportable even if a status update was in flight.
  await expect.poll(async () => Number(await position.getAttribute("min")), { timeout: 24_000 }).toBeLessThan(-31);
  await replay.getByLabel("Replay buffer length").selectOption({ label: "30 s" });
  await expect.poll(async () => Number(await position.getAttribute("min"))).toBeGreaterThanOrEqual(-30);
  expect(await page.evaluate(() => localStorage.getItem("hackrf-webui.fm-replay.v1"))).toContain('"seconds":30');

  await bar.getByRole("button", { name: "Audio settings" }).click();
  await bar.getByLabel("Equalizer").selectOption("voice");
  await bar.getByRole("slider", { name: "Receiver volume" }).fill("0.15");
  await expect.poll(async () => (await heard(page)).rms).toBeLessThan(0.08);
  await replay.getByRole("button", { name: "Save clip" }).click();
  await replay.getByRole("spinbutton", { name: "Start" }).fill("30");
  const [whole] = await Promise.all([page.waitForEvent("download"), replay.getByText("Download WAV").click()]);
  const full = await readFile(await whole.path());
  expect(full.length).toBe(44 + 30 * full.readUInt32LE(28));
  const fullSamples = new Int16Array(full.buffer, full.byteOffset + 44, (full.length - 44) / 2);
  expect(Math.sqrt(fullSamples.reduce((sum, sample) => sum + (sample / 32768) ** 2, 0) / fullSamples.length)).toBeGreaterThan(0.25);
  await bar.getByRole("button", { name: "Audio settings" }).click();

  // The controls follow the listener to other pages.
  await page.locator('nav a[href="/settings"]').click();
  await expect(page).toHaveURL(/settings$/);
  await expect(replay.getByLabel("Replay buffer length")).toHaveValue("30");
  await expect(offset).toHaveText("−0:02");
  await page.locator('nav a[href="/fm"]').click();
  await expect(page).toHaveURL(/fm$/);

  // Retuning starts a fresh buffer: the old station is never replayed as the new one.
  await tuneFm(page, "100.5");
  await expect(bar).toContainText("100.5 MHz");
  await expect(offset).toHaveText("LIVE");
  await expect.poll(async () => Number(await position.getAttribute("min"))).toBeGreaterThanOrEqual(-4);

  await bar.getByRole("button", { name: "Stop receiver" }).click();
  await expect(bar).toHaveCount(0);
});

for (const pauseWith of ["Media Session", "replay UI"] as const) {
  const playWith = pauseWith === "Media Session" ? "replay UI" : "Media Session";
  test(`FM stays silent across a dial retune after ${pauseWith} pause until ${playWith} Play`, async ({ page, request }) => {
    await page.addInitScript(() => {
      const handlers = new Map<string, () => void>();
      navigator.mediaSession.setActionHandler = (action, handler) => {
        if (handler) handlers.set(action, () => handler({ action }));
        else handlers.delete(action);
      };
      window.addEventListener("test-media-action", (event) => handlers.get((event as CustomEvent<string>).detail)?.());
    });
    const mediaKey = (action: string) => page.evaluate((detail) => window.dispatchEvent(new CustomEvent("test-media-action", { detail })), action);
    const state = () => page.evaluate(() => navigator.mediaSession.playbackState);
    const mp3 = (hz: number) => execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-ar", "48000", "-f", "mp3",
      "-b:a", "128k", "-flush_packets", "1", "pipe:1"], { input: chirpWav(20, hz) });
    let broadcast = mp3(CHIRP_START_HZ);
    await page.route("**/api/radio/sessions/*/audio*", (route) => route.fulfill({ contentType: "audio/mpeg", body: broadcast }));
    await page.goto("/fm");
    const dial = page.getByRole("textbox", { name: "Dial frequency in MHz" });
    const retune = async (mhz: string) => {
      await dial.fill(mhz);
      await page.getByRole("button", { name: "Tune dial" }).click();
      await expect.poll(async () => (await (await request.get(endpoint)).json()).sessions[0]?.activeStation?.freqMhz)
        .toBe(Number(mhz));
      await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toContain(`${mhz} MHz`);
    };
    await retune("99.9");
    const bar = page.getByRole("region", { name: "Active receiver" });
    const replay = bar.getByRole("group", { name: "FM replay" });
    const position = replay.getByRole("slider");
    const player = bar.locator("audio");
    const original = await player.elementHandle();
    const [{ id }] = (await (await request.get(endpoint)).json()).sessions;
    await expect.poll(async () => Number(await position.getAttribute("min"))).toBeLessThan(-3);
    await position.fill("-2");
    await expect(replay.getByRole("status")).toHaveText("−0:02");
    await expect.poll(async () => (await heard(page)).rms).toBeGreaterThan(0.05);
    if (pauseWith === "Media Session") await mediaKey("pause");
    else await replay.getByRole("button", { name: "Pause replay" }).click();
    await expect.poll(state).toBe("paused");
    await expect(replay.getByRole("button", { name: "Play replay" })).toBeVisible();
    await expect.poll(async () => (await heard(page)).rms).toBeLessThan(0.001);

    broadcast = mp3(1300);
    await retune("100.5");
    await expect(replay).toBeVisible();
    await expect(player).toHaveCount(1);
    expect(await original!.evaluate((el) => el.isConnected)).toBe(false);
    await expect.poll(async () => Number(await position.getAttribute("min"))).toBeLessThan(-0.75);
    expect((await heard(page)).rms, "the new station is decoding but must stay silent before Play").toBeLessThan(0.001);
    await expect.poll(state).toBe("paused");
    await expect(replay.getByRole("button", { name: "Play replay" })).toBeVisible();
    expect(Number(await position.getAttribute("min")), "the old station buffer was discarded").toBeGreaterThan(-3);

    if (playWith === "Media Session") await mediaKey("play");
    else await replay.getByRole("button", { name: "Play replay" }).click();
    await expect.poll(state).toBe("playing");
    // A window straddling Play can have power but too few zero crossings.
    await expect.poll(async () => {
      const sample = await heard(page);
      return sample.rms > 0.05 && sample.second > 45;
    }, { message: "only the new station's higher tone should reach the output" }).toBe(true);
    expect((await (await request.get(endpoint)).json()).sessions[0]).toMatchObject({ id, activeStation: { freqMhz: 100.5 } });
  });
}

test("FM audio waits for the previous tab to go silent before taking over without resetting replay", async ({ page, context, request }) => {
  const focusKey = "hackrf-webui.receiver-output.v1";
  // Hold just the first document's focus messages, not its audio renderer or session feed.
  await page.addInitScript((key) => {
    const pending: (() => void)[] = [];
    let held = true;
    const defer = (event: MessageEvent | StorageEvent, replay: () => void) => {
      if (!held) return;
      event.stopImmediatePropagation();
      pending.push(replay);
    };
    const NativeChannel = window.BroadcastChannel;
    window.BroadcastChannel = class extends NativeChannel {
      constructor(name: string) {
        super(name);
        if (name === key) this.addEventListener("message", (event: MessageEvent) => {
          defer(event, () => this.dispatchEvent(new MessageEvent("message", { data: event.data })));
        });
      }
    };
    window.addEventListener("storage", (event) => {
      if (event.key === key) defer(event, () => window.dispatchEvent(new StorageEvent("storage", {
        key: event.key, newValue: event.newValue, storageArea: localStorage,
      })));
    });
    Object.assign(window, { focusGate: {
      pending: () => pending.length,
      deliver: () => { held = false; pending.splice(0).forEach((replay) => replay()); },
    } });
  }, focusKey);
  // Record the output-stage gate transitions in browser time, independent of
  // the analyser's retained samples. This catches overlap during delivery too.
  await context.addInitScript(() => {
    const levels: { time: number; level: number }[] = [];
    const outputs = new WeakSet<AudioParam>();
    const connect = AudioNode.prototype.connect as (this: AudioNode, ...args: unknown[]) => unknown;
    AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
      if (this instanceof GainNode && args[0] instanceof AudioDestinationNode) outputs.add(this.gain);
      return connect.apply(this, args);
    } as typeof AudioNode.prototype.connect;
    const value = Object.getOwnPropertyDescriptor(AudioParam.prototype, "value")!;
    Object.defineProperty(AudioParam.prototype, "value", { ...value, set(this: AudioParam, level: number) {
      value.set!.call(this, level);
      if (outputs.has(this)) levels.push({ time: performance.timeOrigin + performance.now(), level });
    } });
    Object.assign(window, { focusLevels: levels });
  });
  const broadcast = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-ar", "48000", "-f", "mp3",
    "-b:a", "128k", "-flush_packets", "1", "pipe:1"], { input: chirpWav(45) });
  await context.route("**/api/radio/sessions/*/audio*", (route) =>
    route.fulfill({ contentType: "audio/mpeg", body: broadcast }));
  await page.goto("/fm");
  await tuneFm(page, "99.9");
  const bar = page.getByRole("region", { name: "Active receiver" });
  const replay = bar.getByRole("group", { name: "FM replay" });
  const position = replay.getByRole("slider");
  const audio = await bar.locator("audio").elementHandle();
  await expect.poll(async () => Number(await position.getAttribute("min"))).toBeLessThan(-2);
  await position.fill("-2");
  await expect(replay.getByRole("status")).toHaveText("−0:02");
  await expect.poll(async () => (await heard(page)).rms).toBeGreaterThan(0.05);
  const second = await context.newPage();
  await second.goto("/fm");
  const remote = second.getByRole("region", { name: "Active receiver" });
  await remote.getByRole("button", { name: "Resume receiver audio" }).click();
  await expect(remote.getByRole("group", { name: "FM replay" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { focusGate: { pending(): number } }).focusGate.pending())).toBeGreaterThan(0);
  // More than two analyser windows: the new player has decoded audio, but it
  // must not reach its output even though the old tab has not seen the request.
  for (let sample = 0; sample < 3; sample++) {
    await second.waitForTimeout(200);
    expect((await heard(page)).rms).toBeGreaterThan(0.05);
    expect((await heard(second)).rms, "requester must stay silent while the owner is still audible").toBeLessThan(0.001);
  }
  await page.evaluate(() => (window as unknown as { focusGate: { deliver(): void } }).focusGate.deliver());
  await expect.poll(async () => (await heard(second)).rms).toBeGreaterThan(0.05);
  await expect.poll(async () => (await heard(page)).rms).toBeLessThan(0.001);
  const levels = (tab: Page) => tab.evaluate(() => (window as unknown as {
    focusLevels: { time: number; level: number }[];
  }).focusLevels);
  const [previous, next] = await Promise.all([levels(page), levels(second)]);
  const silenced = previous.find((entry, index) => entry.level === 0 && previous[index - 1]?.level > 0);
  const granted = next.find((entry) => entry.level > 0);
  expect(silenced, "the former owner must close its actual output gate").toBeDefined();
  expect(granted, "the new owner must open its actual output gate").toBeDefined();
  expect(granted!.time, "no overlap at the two output gates").toBeGreaterThanOrEqual(silenced!.time);
  await expect(replay.getByRole("status")).toHaveText("−0:02");
  const changes: string[] = [];
  page.on("request", (req) => { if (req.url().includes(endpoint) && req.method() !== "GET") changes.push(req.method()); });
  const [{ id }] = (await (await request.get(endpoint)).json()).sessions;
  await page.locator('nav a[href="/settings"]').click();
  await expect(page).toHaveURL(/settings$/);
  await bar.getByRole("button", { name: "Listen in this tab" }).click();
  await expect.poll(async () => (await heard(page)).rms).toBeGreaterThan(0.05);
  await expect.poll(async () => (await heard(second)).rms).toBeLessThan(0.001);
  expect(await audio!.evaluate((el) => el.isConnected && !(el as HTMLAudioElement).paused)).toBe(true);
  await expect(replay.getByRole("status")).toHaveText("−0:02");
  expect((await (await request.get(endpoint)).json()).sessions[0].id).toBe(id);
  expect(changes).toEqual([]);
  await page.locator('nav a[href="/fm"]').click();
  await tuneFm(page, "100.5");
  await expect(page).toHaveTitle(/100\.5 MHz.*HackRF WebUI/);
  await expect.poll(async () => (await heard(page)).rms).toBeGreaterThan(0.05);
  const [retuned] = (await (await request.get(endpoint)).json()).sessions;
  expect(retuned).toMatchObject({ id, activeStation: { freqMhz: 100.5 } });
  await expect(remote).toContainText("100.5 MHz");
  await expect(remote.getByRole("group", { name: "FM replay" })).toBeVisible();
  await expect.poll(async () => (await heard(second)).rms).toBeLessThan(0.001);
  await expect(bar.locator("audio")).toHaveCount(1);
  await expect(remote.locator("audio")).toHaveCount(1);
});

test("native audio waits for the owner to reload before taking over with one click", async ({ page, context, request }) => {
  await context.addInitScript(() => {
    Reflect.deleteProperty(window, "AudioWorkletNode");
    Reflect.deleteProperty(window, "MediaSource");
  });
  await page.addInitScript(() => {
    const key = "hackrf-webui.receiver-output.v1";
    const NativeChannel = window.BroadcastChannel;
    window.BroadcastChannel = class extends NativeChannel {
      constructor(name: string) {
        super(name);
        if (name === key) this.addEventListener("message", (event) => event.stopImmediatePropagation());
      }
    };
    window.addEventListener("storage", (event) => { if (event.key === key) event.stopImmediatePropagation(); });
  });
  await context.route("**/api/radio/sessions/*/audio*", (route) =>
    route.fulfill({ contentType: "audio/wav", body: chirpWav(30) }));
  await page.goto("/fm");
  await tuneFm(page, "99.9");
  const first = page.getByRole("region", { name: "Active receiver" }).locator("audio");
  const clock = (tab: Page) => tab.locator(".rx-bar audio").evaluate((el: HTMLAudioElement) => el.currentTime);
  await expect.poll(() => clock(page)).toBeGreaterThan(0.1);
  await expect(first).toHaveJSProperty("muted", false);
  const [{ id, streamId }] = (await (await request.get(endpoint)).json()).sessions;
  const second = await context.newPage();
  await second.goto("/fm");
  const bar = second.getByRole("region", { name: "Active receiver" });
  const player = bar.locator("audio");
  const changes: string[] = [];
  for (const tab of [page, second]) {
    tab.on("request", (req) => { if (req.url().includes(endpoint) && req.method() !== "GET") changes.push(req.method()); });
  }
  await bar.getByRole("button", { name: "Resume receiver audio" }).click();
  await expect.poll(() => clock(second)).toBeGreaterThan(0.1);
  await expect(first).toHaveJSProperty("muted", false);
  await expect(player).toHaveJSProperty("muted", true);

  await page.reload();
  await expect(first).toHaveJSProperty("muted", true);
  await expect(first).not.toHaveAttribute("src", /.+/);
  await expect(player).toHaveJSProperty("muted", false);
  await expect.poll(() => clock(second)).toBeGreaterThan(0.5);
  expect(changes).toEqual([]);
  expect((await (await request.get(endpoint)).json()).sessions[0]).toMatchObject({ id, streamId });
});

test("FM restores live sound and reports the rejected target before a retry", async ({ page, request }) => {
  const broadcast = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-ar", "48000", "-f", "mp3",
    "-b:a", "128k", "-flush_packets", "1", "pipe:1"], { input: chirpWav(20) });
  await page.route("**/api/radio/sessions/*/audio*", (route) =>
    route.fulfill({ status: 200, contentType: "audio/mpeg", body: broadcast }));
  // The simulator always accepts tuning. Isolate a rejected PATCH at the browser
  // boundary; fm-retune.test.ts drives the actual RETUNE_FAILED telemetry parser.
  await page.context().addInitScript(() => {
    const NativeSource = window.EventSource;
    window.EventSource = class extends NativeSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (String(url).includes("/api/radio/sessions/")) {
          window.addEventListener("receiver-test", (event) => {
            const { type, data } = (event as CustomEvent).detail;
            this.dispatchEvent(new MessageEvent(type, { data }));
          });
        }
      }
    };
  });
  await page.goto("/fm");
  await tuneFm(page, "99.9");
  const bar = page.getByRole("region", { name: "Active receiver" });
  const replay = bar.getByRole("group", { name: "FM replay" });
  await expect(replay).toBeVisible();
  await expect.poll(async () => (await heard(page)).rms).toBeGreaterThan(0.05);
  // Use two real documents on the same origin. Only the retune feed is injected.
  const peer = await page.context().newPage();
  await peer.goto("/fm");
  const otherBar = peer.getByRole("region", { name: "Active receiver" });
  await expect(otherBar).toContainText("99.9 MHz");
  await expect(otherBar.locator("audio[src]")).toHaveCount(0);
  const [original] = (await (await request.get(endpoint)).json()).sessions;
  const url = `${endpoint}/${original.id}`;
  await page.route(`**${url}`, (route) => route.fulfill({ json: {
    ...original, pendingStation: route.request().postDataJSON().station, state: "tuning",
    updatedAt: new Date(Date.now() + 10_000).toISOString(),
  } }), { times: 1 });
  await tuneFm(page, "100.5");
  await expect(bar).toContainText("100.5 MHz");
  await expect(replay).toHaveCount(0);
  const message = "Could not tune to 100.5 MHz. Still listening at 99.9 MHz.";
  const clock = Date.now();
  // A retry initiated by a different tab arrives only through the session feed.
  // The rejection should persist across ordinary telemetry, not a new tune.
  const target = { id: "second", name: "Other", freqMhz: 100.5 };
  const timeout = "FM tuning was not confirmed. Select the station again to retry or stop the receiver.";
  const receive = (offset: number, patch: Record<string, unknown>, error?: string) => {
    const snapshot = { ...original, ...patch, updatedAt: new Date(clock + offset).toISOString() };
    const detail = error
      ? { type: "session-error", data: JSON.stringify({ type: "session-error", sessionId: original.id, message: error, snapshot }) }
      : { type: "snapshot", data: JSON.stringify(snapshot) };
    return Promise.all([page, peer].map((tab) => tab.evaluate((message) =>
      window.dispatchEvent(new CustomEvent("receiver-test", { detail: message })), detail)));
  };
  await receive(11_000, { message }, message);
  await expect(bar).toContainText("99.9 MHz");
  await expect(replay.getByRole("status")).toHaveText("LIVE");
  await expect.poll(async () => (await heard(page)).rms).toBeGreaterThan(0.05);
  await expect(page.getByRole("alert").filter({ hasText: message })).toBeVisible();
  await expect(peer.getByRole("alert").filter({ hasText: message })).toBeVisible();
  await receive(12_000, { message: "Still on air." });
  await expect(page.getByText(message)).toBeVisible();
  await receive(13_000, { state: "tuning", pendingStation: target });
  await expect(replay).toHaveCount(0);
  await expect.soft(page.getByText(message)).toHaveCount(0, { timeout: 1000 });
  await receive(14_000, { state: "error", lastError: timeout, audioAvailable: false, pendingStation: target }, timeout);
  await expect(page.getByRole("alert").filter({ hasText: timeout })).toBeVisible();
  await expect(peer.getByRole("alert").filter({ hasText: timeout })).toBeVisible();
  await expect(page.getByText(message)).toHaveCount(0);
  await receive(15_000, { activeStation: target });
  await expect(replay.getByRole("status")).toHaveText("LIVE");
  await expect(page.getByText(timeout)).toHaveCount(0);
  await expect(peer.getByText(timeout)).toHaveCount(0);
  await expect(peer.getByText(message)).toHaveCount(0);
  await expect(otherBar).toContainText("100.5 MHz");
  await expect(otherBar.locator("audio[src]")).toHaveCount(0);
  await expect(page.getByText(message)).toHaveCount(0);
  await receive(11_000, { message }, message); // A stale event cannot restore the old alert.
  await receive(16_000, { activeStation: target });
  await expect(bar).toContainText("100.5 MHz");
  await expect(page.getByText(message)).toHaveCount(0);
  await receive(17_000, { message }, message);
  await page.getByRole("alert").filter({ hasText: message }).getByRole("button", { name: "Dismiss" }).click();
  await receive(18_000, { message: "Still on air." });
  await expect(page.getByText(message)).toHaveCount(0);
  await tuneFm(page, "100.5");
  await expect(bar).toContainText("100.5 MHz");
  await expect(replay.getByRole("status")).toHaveText("LIVE");
  await expect(page.getByText(message)).toHaveCount(0);
  const [retried] = (await (await request.get(endpoint)).json()).sessions;
  expect(retried).toMatchObject({ id: original.id, streamId: original.streamId, activeStation: { freqMhz: 100.5 } });
});

test("FM stays audible with the plain player when the browser cannot buffer audio", async ({ page }) => {
  await page.addInitScript(() => {
    delete (window as unknown as Record<string, unknown>).AudioWorkletNode;
    delete (window as unknown as Record<string, unknown>).MediaSource;
  });
  await page.goto("/fm");
  await tuneFm(page, "99.9");
  const bar = page.getByRole("region", { name: "Active receiver" });
  await expect(bar).toContainText("99.9 MHz");
  const player = page.locator("audio[src*='/audio']");
  await expect(player).toHaveCount(1);
  await expect(bar.getByRole("group", { name: "FM replay" })).toHaveCount(0);
  await bar.getByRole("button", { name: "Mute receiver", exact: true }).click();
  await expect(player).toHaveJSProperty("muted", true);
});

test("replay is offered for FM only", async ({ page }) => {
  await page.goto("/pmr");
  await page.getByText("CH1", { exact: true }).first().locator("..").getByRole("button").click();
  const bar = page.getByRole("region", { name: "Active receiver" });
  await expect(bar).toContainText("446.00625 MHz");
  await expect(page.locator("audio[src*='/audio']")).toHaveCount(1);
  await expect(bar.getByRole("group", { name: "FM replay" })).toHaveCount(0);
  await expect(bar.getByRole("button", { name: /replay/i })).toHaveCount(0);
});

test("phone: replay controls start folded, open on demand and fit the screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/fm");
  await page.getByRole("button", { name: "Show Filters" }).click();
  await tuneFm(page, "99.9");
  await page.keyboard.press("Escape");
  const bar = page.getByRole("region", { name: "Active receiver" });
  await expect(bar).toContainText("99.9 MHz");
  const toggle = bar.getByRole("button", { name: "Replay controls" });
  await expect.poll(() => bar.locator("audio").evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(0.1);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toContainText("LIVE");
  await expect(bar.getByRole("group", { name: "FM replay" })).toHaveCount(0);
  const folded = (await bar.boundingBox())!.height;

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const replay = bar.getByRole("group", { name: "FM replay" });
  for (const name of ["Back 30 seconds", "Back 10 seconds", "Pause replay", "Forward 10 seconds", "Go live", "Save clip"]) {
    const box = (await replay.getByRole("button", { name }).boundingBox())!;
    expect(box.x, name).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, name).toBeLessThanOrEqual(390);
    expect(box.height, name).toBeGreaterThanOrEqual(40);
    expect(box.width, name).toBeGreaterThanOrEqual(40);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect((await bar.boundingBox())!.height).toBeLessThan(folded + 110);
  await expect(bar.getByRole("button", { name: "Stop receiver" })).toBeVisible();

  await page.setViewportSize({ width: 320, height: 640 });
  const station = bar.getByRole("link");
  expect.soft(await station.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await replay.getByRole("button", { name: "Pause replay" }).click();
  await expect.soft(replay.getByRole("button", { name: "Go live" })).toHaveText("Go live");
  await expect.soft(replay.getByText("Paused", { exact: true })).toBeVisible();
  await expect.poll(async () => Number(await replay.getByRole("slider").getAttribute("min"))).toBeLessThan(-3);
  await replay.getByRole("button", { name: "Save clip" }).click();
  const inputs = replay.getByRole("spinbutton");
  await inputs.first().fill("3");
  await inputs.last().fill("1");
  const [clip] = await Promise.all([page.waitForEvent("download"), replay.getByText("Download WAV").click()]);
  const wav = await readFile(await clip.path());
  expect(wav.length).toBe(44 + 2 * wav.readUInt32LE(28));
  await toggle.click();
  await expect(replay).toHaveCount(0);
});