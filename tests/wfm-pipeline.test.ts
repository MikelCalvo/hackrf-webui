import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import Module, { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { RadioEventBus } from "@/server/radio/event-bus";
import { RadioSessionStore } from "@/server/radio/session-store";

// Decode what the open HTTP reader received, including any delayed MP3.
// Compare the largest 20 ms window of each tone. A whole-stream mean could
// hide a short burst of the probe in a much longer recording of the origin.
function levels(audio: Buffer) {
  const pcm = execFileSync("ffmpeg", ["-v", "error", "-f", "mp3", "-i", "pipe:0",
    "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"], { input: audio, timeout: 5000 });
  function peak(hz: number) {
    let max = 0;
    for (let start = 0; start + 320 <= pcm.length / 2; start += 160) {
      let x = 0, y = 0;
      for (let n = 0; n < 320; n++) {
        const sample = pcm.readInt16LE(2 * (start + n)) / 32768;
        const a = 2 * Math.PI * hz * n / 16000;
        x += Math.cos(a) * sample;
        y += Math.sin(a) * sample;
      }
      max = Math.max(max, 2 * Math.hypot(x, y) / 320);
    }
    return max;
  }
  return { origin: peak(440), probe: peak(2600) };
}

async function until(check: () => boolean, label: string) {
  const end = Date.now() + 5500;
  while (!check()) {
    assert.ok(Date.now() < end, label);
    await delay(15);
  }
}

const dir = mkdtempSync(path.join(tmpdir(), "wfm-pipe-"));
after(() => rmSync(dir, { recursive: true, force: true }));

for (const outcome of ["restore ACK", "probe rejection", "cancelled selection", "confirmed selection"] as const) {
  test(`open FM GET with delayed MP3: ${outcome}`, { timeout: 25000 }, async (t) => {
    const flags = spawnSync("pkg-config", ["--cflags", "libhackrf"], { encoding: "utf8" });
    const ffmpeg = spawnSync("which", ["ffmpeg"], { encoding: "utf8" });
    if (flags.status !== 0 || spawnSync("cc", ["--version"]).status !== 0 || ffmpeg.status !== 0) {
      return t.skip("Native test needs a C compiler, libhackrf headers and ffmpeg, not a radio");
    }
    const exe = path.join(dir, "receiver");
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    if (!fs.existsSync(exe)) execFileSync("cc", ["-std=c11", "-O2", "tests/wfm-offline.c", "-o", exe,
      ...flags.stdout.trim().split(/\s+/).filter(Boolean), "-lm"]);
    if (!fs.existsSync(path.join(dir, "ffmpeg"))) symlinkSync(ffmpeg.stdout.trim(), path.join(dir, "ffmpeg"));
    for (const [key, value] of Object.entries({
      PATH: dir, HACKRF_WEBUI_NATIVE_BIN: exe, HACKRF_WEBUI_SIMULATOR: "0",
      HACKRF_WEBUI_DB_PATH: path.join(dir, "rx.sqlite"), HACKRF_WEBUI_CAPTURE_ROOT: path.join(dir, "captures"),
      HACKRF_WEBUI_SKIP_AI: "1", HACKRF_WEBUI_TOKEN: "", NEXT_PUBLIC_HACKRF_WEBUI_TOKEN: "",
      REJECT_PROBE: outcome === "probe rejection" ? "1" : "0",
    })) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    }
    t.mock.method(fs, "readdirSync", new Proxy(fs.readdirSync, {
      apply(fn, self, args) {
        return args[0] === "/sys/bus/usb/devices" ? [] : Reflect.apply(fn, self, args);
      },
    }));
    syncBuiltinESMExports();
    const loader = Module as typeof Module & { _load: (id: string, parent: unknown, main: boolean) => unknown };
    const load = loader._load;
    t.mock.method(loader, "_load", (id: string, parent: unknown, main: boolean) =>
      id === "server-only" ? {} : load.call(loader, id, parent, main));
    const { hackrfService } = await import("@/server/hackrf");
    const { FmSession } = await import("@/server/radio/fm-session");
    const { radioSupervisor } = await import("@/server/radio/supervisor");
    const { GET } = await import("@/app/api/radio/sessions/[sessionId]/audio/route");
    const { NextRequest } = await import("next/server");
    const fm = new FmSession({ kind: "fm", module: "fm", station: { freqMhz: 99.9, id: "first", name: "First" },
      controls: { lna: 16, vga: 12, audioGain: 1 } }, new RadioSessionStore(), new RadioEventBus());
    const snapshot = () => {
      const s = fm.getSnapshot();
      assert.equal(s.kind, "fm");
      return s;
    };
    t.mock.method(radioSupervisor, "getManagedSession", (id: string) => id === fm.id ? fm : null);
    const { createSimulatedSpectrumFrame } = await import("@/server/hackrf-simulator");
    const selection = outcome.endsWith("selection");
    t.mock.method(hackrfService, "getSpectrumFeed", () => ({
      frame: selection ? createSimulatedSpectrumFrame(99_900_000, "wfm", Date.now()) : null,
      owner: "audio", stream: { demodMode: "wfm" }, state: "waiting", message: "",
    }));
    // Hold real encoded bytes across the ACK; never invent or relabel packets.
    const start = hackrfService.startWfmStream.bind(hackrfService);
    const held: Uint8Array[] = [];
    let hold = false;
    t.mock.method(hackrfService, "startWfmStream", async (...args: Parameters<typeof start>) => {
      const raw = await start(...args);
      return raw.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(bytes, out) {
          if (hold) { held.push(bytes); return; }
          for (const packet of held.splice(0)) out.enqueue(packet);
          out.enqueue(bytes);
        },
      }));
    });
    try {
      await fm.start();
      const streamId = snapshot().streamId;
      const request = new NextRequest(`http://127.0.0.1/api/radio/sessions/${fm.id}/audio`);
      const res = await GET(request, { params: Promise.resolve({ sessionId: fm.id }) });
      assert.equal(res.status, 200);
      const reader = res.body!.getReader();
      const packets: Buffer[] = [];
      const consume = (async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) return;
          packets.push(Buffer.from(value));
        }
      })();
      try {
        const bytes = () => packets.reduce((total, b) => total + b.length, 0);
        await until(() => bytes() > 6500, "initial MP3");
        hold = true;
        await fm.update({ seek: 1 });
        if (outcome === "restore ACK") {
          await until(() => snapshot().activeStation?.freqMhz === 101.1, "probe");
          await until(() => !!snapshot().telemetry, "probe DSP still reporting");
          await fm.update({ seek: 0 });
        } else if (selection) {
          await until(() => snapshot().pendingStation?.freqMhz === 100.5, "selection");
          if (outcome === "cancelled selection") await fm.update({ seek: 0 });
        }
        const target = outcome === "confirmed selection" ? 100.5 : 99.9;
        await until(() => snapshot().audioAvailable && snapshot().activeStation?.freqMhz === target, "confirmed station");
        if (outcome === "probe rejection") assert.match(snapshot().seekMessage ?? "", /rejected/i);
        assert.equal(snapshot().streamId, streamId);
        const before = bytes();
        assert.ok(held.length > 0);
        const delayed = held.reduce((n, packet) => n + packet.length, 0);
        hold = false;
        await until(() => !held.length && bytes() > before + delayed + 12000, "fresh audio after the backlog");
        const audio = Buffer.concat(packets);
        // The freshly delivered tail may start mid-frame. Decode it separately
        // to ensure replaying the old origin alone cannot satisfy the control.
        const fresh = levels(audio.subarray(before + delayed));
        assert.ok((target === 100.5 ? fresh.probe : fresh.origin) > 0.045, "confirmed station must resume");
        const measured = levels(audio);
        t.diagnostic(`Decoded MP3 peak levels ${JSON.stringify(measured)}`);
        assert.ok(measured.origin > 0.045, "origin must play");
        if (selection && target === 100.5) assert.ok(measured.probe > 0.045, "confirmed selection must play");
        else assert.ok(measured.probe < 0.012, "exploratory audio reached the GET after restoration");
      } finally {
        await reader.cancel();
        await consume;
      }
    } finally { await fm.stop(); }
  });
}