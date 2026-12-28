import { spawn, type ChildProcessByStdio } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { UsbThroughputResult } from "@/lib/types";
import { USB_TEST_INSUFFICIENT_BANDWIDTH } from "@/lib/usb-link";
import type { UsbLinkObservation } from "@/server/usb-link";

export const USB_TEST_SAMPLE_RATE = 8_000_000;
const SECONDS = 2;
const SAMPLES = USB_TEST_SAMPLE_RATE * SECONDS;
const BYTES = SAMPLES * 2; // One signed byte per I and Q component.
const RUN_TIMEOUT_MS = 8_000;
// Even the nominal link rate must fit the payload, with time left for USB overhead and startup.
const MIN_TEST_LINK_MBPS = (BYTES * 8) / (RUN_TIMEOUT_MS * 1_000);
const TERMINATION_GRACE_MS = 200;

type UsbTestRefusal = "unavailable" | "insufficient-bandwidth";

export class UsbTestError extends Error {
  constructor(readonly code: UsbTestRefusal | "busy" | "cancelled" | "timeout" | "failed") {
    super({
      busy: "Stop the active receiver session or wait for the other USB throughput test.",
      unavailable: "A single HackRF One with a known USB link and hackrf_transfer is required.",
      "insufficient-bandwidth": USB_TEST_INSUFFICIENT_BANDWIDTH,
      cancelled: "RX throughput test cancelled.",
      timeout: "RX throughput test timed out.",
      failed: "RX throughput test did not complete. Check the connection and try again.",
    }[code]);
  }
}

export function usbReceiveArgs(): string[] {
  // No request data enters the command. No TX, amplifier, antenna power, or output file.
  return ["-r", "-", "-f", "100000000", "-s", String(USB_TEST_SAMPLE_RATE), "-n", String(SAMPLES), "-a", "0", "-p", "0", "-l", "0", "-g", "0"];
}

export function usbExecutablePath(command: "hackrf_transfer" | "hackrf_info"): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir.startsWith("/")) continue;
    const file = join(/*turbopackIgnore: true*/ dir, command);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch { /* try the next executable directory */ }
  }
  return null;
}

// Used both for the idle status and just before a test can claim the receiver.
export function usbTestReadiness(observation: UsbLinkObservation | null, simulator: boolean):
  { refusal: null; binary: string | null } | { refusal: UsbTestRefusal } {
  if (simulator && !observation) return { refusal: null, binary: null };
  if (!observation?.identity || observation.link.speedMbps === null) return { refusal: "unavailable" };
  if (simulator) return { refusal: null, binary: null };
  if (observation.link.speedMbps <= MIN_TEST_LINK_MBPS) return { refusal: "insufficient-bandwidth" };
  const binary = usbExecutablePath("hackrf_transfer");
  return binary ? { refusal: null, binary } : { refusal: "unavailable" };
}

function abortError(signal: AbortSignal): UsbTestError {
  return new UsbTestError(signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled");
}

export function runUsbReceive(
  launch: () => ChildProcessByStdio<null, Readable, null>, expectedBytes: number, signal: AbortSignal,
): Promise<{ bytes: number; elapsedMs: number }> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const started = performance.now();
    let child: ReturnType<typeof launch>;
    try { child = launch(); } catch { reject(new UsbTestError("failed")); return; }
    let bytes = 0;
    let failure: UsbTestError | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const stop = (error: UsbTestError) => {
      if (failure) return;
      failure = error;
      child.stdout.destroy();
      child.kill("SIGTERM");
      escalation = setTimeout(() => child.kill("SIGKILL"), TERMINATION_GRACE_MS);
    };
    const aborted = () => stop(abortError(signal));
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > expectedBytes) stop(new UsbTestError("failed"));
    });
    child.stdout.on("error", () => stop(new UsbTestError("failed")));
    child.on("error", () => stop(new UsbTestError("failed")));
    child.once("close", (code) => {
      clearTimeout(escalation);
      signal.removeEventListener("abort", aborted);
      // Do not release the receiver reservation on signal delivery alone.
      if (failure || code !== 0 || bytes !== expectedBytes) reject(failure ?? new UsbTestError("failed"));
      else resolve({ bytes, elapsedMs: Math.max(1, performance.now() - started) });
    });
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
}

export async function measureUsbThroughput(binary: string | null, simulator: boolean, signal: AbortSignal): Promise<UsbThroughputResult> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(RUN_TIMEOUT_MS)]);
  if (simulator) {
    try { await delay(SECONDS * 1_000, undefined, { signal: bounded }); } catch { throw abortError(bounded); }
    return { source: "simulator", measurement: null };
  }
  if (!binary) throw new UsbTestError("unavailable");
  const { bytes, elapsedMs } = await runUsbReceive(
    () => spawn(binary, usbReceiveArgs(), { stdio: ["ignore", "pipe", "ignore"] }), BYTES, bounded,
  );
  return {
    source: "usb",
    measurement: { sampleRateHz: USB_TEST_SAMPLE_RATE, bytes, elapsedMs, megabytesPerSecond: bytes / elapsedMs / 1_000 },
  };
}
