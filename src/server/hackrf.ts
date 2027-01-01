import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { Readable } from "node:stream";
import path from "node:path";
import os from "node:os";

import type {
  ActivityCaptureRequestMeta,
  AudioDemodMode,
  HardwareStatus,
  UsbLinkStatus,
  SignalLevelTelemetry,
  SpectrumFeedSnapshot,
  SpectrumFrame,
  StreamRequest,
  StreamSessionSnapshot,
} from "@/lib/types";
import { FM_HIGH, FM_LOW } from "@/lib/fm-tuner";
import type { FmRds } from "@/lib/fm-rds";
import { TELEMETRY_REPORT_INTERVAL_MS } from "@/lib/signal-activity";
import { adsbRuntime } from "@/server/adsb-runtime";
import { persistCapturedActivity } from "@/server/activity-events";
import { FmRdsDecoder } from "@/server/fm-rds";
import { hackrfDeviceService } from "@/server/hackrf-device";
import { hackrfProductLabel, parseHackrfInfoOutput } from "@/server/hackrf-info";
import { terminateChildProcess } from "@/server/process-lifecycle";
import { aisRuntime } from "@/server/ais-runtime";
import { projectBinPath } from "@/server/project-paths";
import { getSimulatedUsbFixture, readUsbLink, type UsbLinkObservation } from "@/server/usb-link";
import { USB_TEST_SAMPLE_RATE, usbExecutablePath, usbTestReadiness } from "@/server/usb-performance";
import { parseSpectrumFrameLine } from "@/server/spectrum-telemetry";
import { capturePrefixForSession } from "@/server/storage";
import {
  createSimulatedAudioStream,
  createSimulatedHardwareStatus,
  createSimulatedSpectrumFrame,
  createSimulatedTelemetry,
  isHackrfSimulatorEnabled,
} from "@/server/hackrf-simulator";

const RDS_RE = /^RDS freq=([1-9]\d{7,8}) blocks=([0-9A-F]{4}(?:,[0-9A-F]{4}){3})(?![\s\S])/;
const LEVEL_RE = /LEVEL rms=([0-9.]+) peak=([0-9.]+) rf=([0-9.]+)(?: clipped=(\d+) samples=(\d+))?/;
const RECORDING_OPEN_WAV_RE = /^Recording activity WAV: (.+)$/;
const RECORDING_OPEN_IQ_RE = /^Recording activity IQ: (.+)$/;
const RECORDING_SAVED_WAV_RE = /^Recording saved WAV: (.+)$/;
const RECORDING_SAVED_IQ_RE = /^Recording saved IQ: (.+)$/;
const RETUNED_RE = /^RETUNED target=([0-9.]+) MHz tuned=([0-9.]+) MHz$/;
const RETUNE_FAILED_RE = /^RETUNE_FAILED target=([0-9.]+) MHz error=(.+)$/;
const RETUNE_SETTLE_MS = 450;
const CAPTURE_FINALIZE_SETTLE_MS = 400;

type CaptureDescriptor = {
  module: ActivityCaptureRequestMeta["module"];
  mode: ActivityCaptureRequestMeta["mode"];
  activityEventId: string | null;
  burstEventId: string | null;
  bandId: string | null;
  channelId: string | null;
  channelNumber: number | null;
  channelNotes: string | null;
  squelch: number | null;
  sourceMode: ActivityCaptureRequestMeta["sourceMode"];
  gpsdFallbackMode: ActivityCaptureRequestMeta["gpsdFallbackMode"];
  sourceStatus: ActivityCaptureRequestMeta["sourceStatus"];
  sourceDetail: string | null;
  regionId: string | null;
  regionName: string | null;
  countryId: string | null;
  countryCode: string | null;
  countryName: string | null;
  cityId: string | null;
  cityName: string | null;
  resolvedLatitude: number | null;
  resolvedLongitude: number | null;
  label: string;
  freqHz: number;
  demodMode: AudioDemodMode;
};

type PendingActivityCapture = {
  startedAtMs: number;
  descriptor: CaptureDescriptor;
  audioPath: string | null;
  iqPath: string | null;
  savedAudioPath: string | null;
  savedIqPath: string | null;
  rmsSum: number;
  rmsCount: number;
  rmsPeak: number | null;
  peakPeak: number | null;
  rfPeak: number | null;
  finalizeTimer: ReturnType<typeof setTimeout> | null;
};

type StreamCaptureContext = {
  capturePrefix: string;
  descriptor: CaptureDescriptor;
  device: {
    label: string | null;
    serial: string | null;
    firmware: string | null;
    hardware: string | null;
  };
  rf: {
    lna: number;
    vga: number;
    audioGain: number;
  };
  onCapturePersisted: StreamRequest["onCapturePersisted"];
  pendingSegment: PendingActivityCapture | null;
};

type ActiveStreamBase = {
  session: StreamSessionSnapshot;
  telemetry: SignalLevelTelemetry | null;
  spectrum: SpectrumFrame | null;
  retuneTimer: ReturnType<typeof setTimeout> | null;
  retuneDescriptorRollback: CaptureDescriptor | null;
  pendingRetuneDescriptor: CaptureDescriptor | null;
  captureContext: StreamCaptureContext | null;
};

type ObservedRds = Pick<FmRds, "freqHz" | "updatedAt" | "pi" | "ps" | "alternativeFrequenciesHz">;

type NativeRdsState = {
  decoder: FmRdsDecoder;
  reportPending: boolean;
  reported: { frame: SpectrumFrame; fields: ObservedRds } | null;
  epoch: number;
  suspended: boolean;
  survey: boolean;
  disconnected: boolean;
  stopping: boolean;
};

type NativeActiveStream = ActiveStreamBase & {
  source: "native";
  rds: NativeRdsState | null;
  hackrf: ReturnType<typeof spawn>;
  ffmpeg: ReturnType<typeof spawn>;
  morsePcmDir: string | null;
  morsePcmReader: ReturnType<typeof createReadStream> | null;
};

type SimulatedActiveStream = ActiveStreamBase & {
  source: "simulator";
  telemetryTimer: ReturnType<typeof setInterval> | null;
  closeAudio: () => void;
};

type ActiveStream = NativeActiveStream | SimulatedActiveStream;

function resetRds(stream: ActiveStream): void {
  if (stream.source === "native" && stream.rds) {
    stream.rds.epoch++;
    stream.rds.reportPending = false;
    stream.rds.reported = null;
    stream.rds.decoder.reset();
  }
}

function listeningRds(stream: ActiveStream, survey = false): NativeRdsState | null {
  if (stream.source !== "native" || stream.session.demodMode !== "wfm" ||
    stream.session.phase !== "running" || stream.session.pendingFreqHz !== null) return null;
  const rds = stream.rds;
  return rds && (survey ? rds.survey : !rds.suspended) && !rds.disconnected && !rds.stopping ? rds : null;
}

function audioRateForMode(mode: AudioDemodMode): string {
  switch (mode) {
    case "cw":
      return "10000";
    case "am":
    case "nfm":
    case "wfm":
    default:
      return "50000";
  }
}

function nativeBinaryPath(): string {
  const customPath = process.env.HACKRF_WEBUI_NATIVE_BIN?.trim();
  return customPath ? path.resolve(customPath) : projectBinPath("hackrf_audio_stream");
}

function commandAvailable(command: string, args: string[] = ["-version"]): boolean {
  const result = spawnSync(command, args, {
    stdio: "ignore",
  });

  return !result.error;
}

// Cache results that never change at runtime so getStatus() doesn't block
// the event loop on every hardware poll during scanning.
let _binaryAvailableCache: boolean | null = null;
let _ffmpegAvailableCache: boolean | null = null;

function cachedBinaryAvailable(): boolean {
  if (_binaryAvailableCache === null) {
    _binaryAvailableCache = existsSync(nativeBinaryPath());
  }
  return _binaryAvailableCache;
}

function cachedFfmpegAvailable(): boolean {
  if (_ffmpegAvailableCache === null) {
    _ffmpegAvailableCache = commandAvailable("ffmpeg");
  }
  return _ffmpegAvailableCache;
}

// A known enumeration binds cached metadata to the device that supplied it.
// Only idle status or native RX startup may open the device with hackrf_info.
const HACKRF_INFO_CACHE_MS = 5_000;
const AUDIO_SAMPLE_RATE_HZ = 2_000_000;
type HackrfInfo = { info: Record<string, string>; cliAvailable: boolean; at: number; identity: string | null };
let infoCache: HackrfInfo | null = null;

function readHackrfInfoSnapshot(observation: UsbLinkObservation, allowProbe: boolean | "identify"): {
  observation: UsbLinkObservation;
  info: HackrfInfo | null;
} {
  if (infoCache?.identity !== observation.identity || observation.link.state === "disconnected") infoCache = null;
  // Background header reads only need one successful identification per USB
  // enumeration. Retry failures slowly; an explicit RX start still revalidates.
  const ttl = allowProbe === "identify" ? (infoCache?.info.board ? Infinity : 60_000) : HACKRF_INFO_CACHE_MS;
  if (observation.identity && (!infoCache || Date.now() - infoCache.at >= ttl) && allowProbe) {
    const result = spawnSync("hackrf_info", [], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 800, killSignal: "SIGKILL", maxBuffer: 32_768,
    });
    const after = readUsbLink();
    // Publish the revalidated link, but never attach metadata to a different generation.
    if (after.identity !== observation.identity || after.link.state === "disconnected") {
      infoCache = null;
    } else {
      const parsed = result.status === 0 ? parseHackrfInfoOutput(result.stdout ?? "") : {};
      infoCache = { info: parsed, cliAvailable: (result.error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT", at: Date.now(), identity: observation.identity };
    }
    return { observation: after, info: infoCache };
  }
  return { observation, info: infoCache };
}

function getHackrfInfo(observation: UsbLinkObservation, allowProbe: boolean): HackrfInfo | null {
  return readHackrfInfoSnapshot(observation, allowProbe).info;
}

function captureDeviceIdentity(observation: UsbLinkObservation, info: HackrfInfo | null) {
  const serial = info?.info.serial?.replace(/\s+/g, "");
  return {
    label: observation.identity ? "HackRF One" : hackrfProductLabel(info?.info.board) || null,
    serial: serial ? (serial.length <= 12 ? serial : `${serial.slice(0, 6)}..${serial.slice(-6)}`) : null,
    firmware: info?.info.firmware ?? null,
    hardware: info?.info.hardware ?? null,
  };
}

function createPendingSegment(descriptor: CaptureDescriptor): PendingActivityCapture {
  return {
    startedAtMs: Date.now(),
    descriptor: { ...descriptor },
    audioPath: null,
    iqPath: null,
    savedAudioPath: null,
    savedIqPath: null,
    rmsSum: 0,
    rmsCount: 0,
    rmsPeak: null,
    peakPeak: null,
    rfPeak: null,
    finalizeTimer: null,
  };
}

class HackRFService {
  private activeStream: ActiveStream | null = null;

  private flushPendingCapture(sessionId: string): void {
    if (this.activeStream?.session.id !== sessionId) {
      return;
    }

    const pending = this.activeStream.captureContext?.pendingSegment ?? null;
    if (!pending) {
      return;
    }

    if (pending.finalizeTimer) {
      clearTimeout(pending.finalizeTimer);
      pending.finalizeTimer = null;
    }

    if (!pending.savedAudioPath && !pending.savedIqPath) {
      return;
    }

    try {
      this.persistPendingCapture(sessionId);
    } catch (error) {
      console.error("[hackrf] Failed to flush pending capture:", error);
    }
  }

  private updateCaptureDescriptor(
    activityCapture: ActivityCaptureRequestMeta | null | undefined,
    label: string,
    freqHz: number,
    updatePendingSegment = false,
  ): void {
    const nextDescriptor = this.buildCaptureDescriptor(activityCapture, label, freqHz);
    if (!nextDescriptor || !this.activeStream?.captureContext) {
      return;
    }

    this.activeStream.captureContext.descriptor = nextDescriptor;
    if (updatePendingSegment && this.activeStream.captureContext.pendingSegment) {
      this.activeStream.captureContext.pendingSegment.descriptor = {
        ...this.activeStream.captureContext.pendingSegment.descriptor,
        ...nextDescriptor,
      };
    }
  }

  private buildCaptureDescriptor(
    activityCapture: ActivityCaptureRequestMeta | null | undefined,
    label: string,
    freqHz: number,
  ): CaptureDescriptor | null {
    if (!this.activeStream?.captureContext) {
      return null;
    }

    const previous = this.activeStream.captureContext.descriptor;
    return activityCapture
      ? {
        module: activityCapture.module,
        mode: activityCapture.mode,
        activityEventId: activityCapture.activityEventId ?? null,
        burstEventId: activityCapture.burstEventId ?? null,
        bandId: activityCapture.bandId ?? null,
        channelId: activityCapture.channelId ?? null,
        channelNumber: activityCapture.channelNumber ?? null,
        channelNotes: activityCapture.channelNotes ?? null,
        squelch: activityCapture.squelch ?? null,
        sourceMode: activityCapture.sourceMode ?? null,
        gpsdFallbackMode: activityCapture.gpsdFallbackMode ?? null,
        sourceStatus: activityCapture.sourceStatus ?? null,
        sourceDetail: activityCapture.sourceDetail ?? null,
        regionId: activityCapture.regionId ?? null,
        regionName: activityCapture.regionName ?? null,
        countryId: activityCapture.countryId ?? null,
        countryCode: activityCapture.countryCode ?? null,
        countryName: activityCapture.countryName ?? null,
        cityId: activityCapture.cityId ?? null,
        cityName: activityCapture.cityName ?? null,
        resolvedLatitude: activityCapture.resolvedLatitude ?? null,
        resolvedLongitude: activityCapture.resolvedLongitude ?? null,
        label,
        freqHz,
        demodMode: this.activeStream.session.demodMode,
      }
      : {
        ...previous,
        label,
        freqHz,
        demodMode: this.activeStream.session.demodMode,
      };
  }

  private completeRetuneSuccess(sessionId: string, freqHz: number, label: string): void {
    if (!this.activeStream || this.activeStream.session.id !== sessionId) {
      return;
    }

    if (this.activeStream.retuneTimer) {
      clearTimeout(this.activeStream.retuneTimer);
      this.activeStream.retuneTimer = null;
    }

    if (this.activeStream.captureContext && this.activeStream.pendingRetuneDescriptor) {
      this.activeStream.captureContext.descriptor = { ...this.activeStream.pendingRetuneDescriptor };
    }

    resetRds(this.activeStream);
    this.activeStream.session.freqHz = freqHz;
    this.activeStream.session.label = label;
    this.activeStream.spectrum = null;
    this.activeStream.telemetry = null;
    this.activeStream.session.telemetry = null;
    this.activeStream.session.phase = "running";
    this.activeStream.session.phaseSince = new Date().toISOString();
    this.activeStream.session.pendingFreqHz = null;
    this.activeStream.session.pendingLabel = null;
    this.activeStream.retuneDescriptorRollback = null;
    this.activeStream.pendingRetuneDescriptor = null;
  }

  private completeRetuneFailure(sessionId: string): void {
    if (!this.activeStream || this.activeStream.session.id !== sessionId) {
      return;
    }

    if (this.activeStream.retuneTimer) {
      clearTimeout(this.activeStream.retuneTimer);
      this.activeStream.retuneTimer = null;
    }

    if (this.activeStream.captureContext && this.activeStream.retuneDescriptorRollback) {
      this.activeStream.captureContext.descriptor = { ...this.activeStream.retuneDescriptorRollback };
    }

    if (this.activeStream.source === "native" && this.activeStream.rds) this.activeStream.rds.survey = false;
    resetRds(this.activeStream);
    this.activeStream.session.phase = "running";
    this.activeStream.session.phaseSince = new Date().toISOString();
    this.activeStream.session.pendingFreqHz = null;
    this.activeStream.session.pendingLabel = null;
    this.activeStream.retuneDescriptorRollback = null;
    this.activeStream.pendingRetuneDescriptor = null;
  }

  getStatus(allowIdleProbe: boolean | "identify" = false, mode: "observe" | "passive" = "observe"): HardwareStatus {
    const binaryPath = nativeBinaryPath();
    const activeStream = this.activeSnapshot();
    const owner = hackrfDeviceService.getOwner()?.id;
    const simulator = isHackrfSimulatorEnabled();
    const aisStatus = simulator ? null : aisRuntime.getStatus();
    const adsbStatus = simulator ? null : adsbRuntime.getStatus();
    const aisActive = owner === "ais" || aisStatus?.state === "running" || aisStatus?.state === "starting";
    const adsbActive = owner === "adsb" || adsbStatus?.state === "running" || adsbStatus?.state === "starting";
    const busy = !!(owner || activeStream || aisActive || adsbActive);
    const fixture = simulator ? getSimulatedUsbFixture() : undefined;
    const observed = !simulator || fixture ? readUsbLink(fixture) : null;
    const binaryAvailable = simulator || cachedBinaryAvailable();
    const ffmpegAvailable = simulator || cachedFfmpegAvailable();
    const { observation, info } = !simulator && observed
      ? readHackrfInfoSnapshot(observed, !busy && allowIdleProbe)
      : { observation: observed, info: null };
    const link = observation?.link ?? { state: "unknown" as const, speedMbps: null };
    const stream = this.activeStream;
    // A dashboard sample describes loss without mutating the receiver. Its
    // owning telemetry loop remains responsible for advancing the RDS epoch.
    if (mode === "observe" && stream?.source === "native" && stream.rds) {
      const disconnected = link.state === "disconnected";
      if (stream.rds.disconnected !== disconnected) {
        stream.rds.disconnected = disconnected;
        resetRds(stream);
      }
    }
    const sampleRateHz = simulator || link.state === "disconnected" ? null
      : owner === "usb-test" ? USB_TEST_SAMPLE_RATE
        : activeStream ? AUDIO_SAMPLE_RATE_HZ : aisActive ? aisStatus?.sampleRate ?? null : adsbActive ? adsbStatus?.sampleRate ?? null : null;
    const refusal = busy ? null : usbTestReadiness(observation, simulator).refusal;
    const usbLink: UsbLinkStatus = {
      ...link,
      source: simulator ? "simulator" : "usb",
      sampleRateHz,
      nominalBytesPerSecond: sampleRateHz === null ? null : sampleRateHz * 2,
      testAvailability: owner === "usb-test" ? "running" : busy ? "busy"
        : refusal ? "unavailable" : "available",
      ...(refusal === "insufficient-bandwidth" ? { testUnavailableReason: refusal } : {}),
    };
    if (simulator) {
      const status = createSimulatedHardwareStatus(binaryPath, activeStream);
      return { ...status, usbLink, ...(link.state === "disconnected" ? { state: "disconnected", message: "Simulated USB device disconnected." } : {}) };
    }

    const cliAvailable = info?.cliAvailable ?? Boolean(usbExecutablePath("hackrf_info"));
    const parsed = info?.info;
    let state: HardwareStatus["state"];
    let message: string;
    if (!binaryAvailable) {
      state = "binary-missing";
      message = "The native binary is missing. Run npm run build:native.";
    } else if (!ffmpegAvailable) {
      state = "ffmpeg-missing";
      message = "ffmpeg is not available on this system.";
    } else if (link.state === "disconnected") {
      state = "disconnected";
      message = "HackRF not found. Connect the device over USB and try again.";
    } else if (!cliAvailable) {
      state = "cli-missing";
      message = "hackrf_info or the HackRF runtime is missing.";
    } else if (observation?.identity || activeStream || aisActive || adsbActive || parsed?.board) {
      state = "connected";
      message = owner === "usb-test" ? "HackRF reserved for a USB throughput test."
        : activeStream ? "HackRF is receiving."
          : aisActive ? "HackRF dedicated to the live AIS decoder."
            : adsbActive ? "HackRF dedicated to the live ADS-B decoder." : "HackRF detected. USB status is not a reception test.";
    } else {
      state = "error";
      message = "HackRF connection could not be verified.";
    }
    return {
      state, message, cliAvailable, binaryAvailable, ffmpegAvailable, binaryPath, activeStream, usbLink,
      product: hackrfProductLabel(parsed?.board) || (observation?.identity ? "HackRF One" : ""),
      firmware: parsed?.firmware ?? "", hardware: parsed?.hardware ?? "", serial: parsed?.serial ? "[redacted]" : "",
    };
  }

  startWfmStream(request: StreamRequest, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    return this.startStreamInternal(request, "wfm", signal);
  }

  startNfmStream(request: StreamRequest, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    return this.startStreamInternal(request, "nfm", signal);
  }

  startAmStream(request: StreamRequest, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    return this.startStreamInternal(request, "am", signal);
  }

  startCwStream(request: StreamRequest, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    return this.startStreamInternal(request, "cw", signal);
  }

  stopStream(): Promise<void> {
    return this.stopAndWait();
  }

  // RDS is transient live-FM data, separate from hardware, spectrum and capture snapshots.
  getWfmRds(streamId: string, freqHz: number): FmRds | null {
    const active = this.activeStream;
    if (!active || active.session.id !== streamId || active.session.freqHz !== freqHz) return null;
    return listeningRds(active)?.decoder.snapshot(freqHz, Date.now()) ?? null;
  }

  getWfmSurveyRds(streamId: string, freqHz: number): FmRds | null {
    const active = this.activeStream;
    if (!active || active.session.id !== streamId || active.session.freqHz !== freqHz) return null;
    return listeningRds(active, true)?.decoder.snapshot(freqHz, Date.now()) ?? null;
  }

  // Private to the session. A later live group must not borrow the offset
  // of a previous report, even when both arrived in the same millisecond.
  getReportedWfmRds(streamId: string, frame: SpectrumFrame | null, survey: boolean): ObservedRds | null {
    const active = this.activeStream;
    if (!active || active.session.id !== streamId || active.session.freqHz !== frame?.centerFreqHz) return null;
    const report = listeningRds(active, survey)?.reported;
    return report && report.frame === frame ? report.fields : null;
  }

  // A seek can start and end at the origin without ever issuing a native command.
  suspendWfmRds(streamId: string | null, suspended: boolean): void {
    const active = this.activeStream;
    if (active?.source !== "native" || active.session.id !== streamId || !active.rds ||
      active.rds.suspended === suspended) return;
    active.rds.suspended = suspended;
    active.rds.survey = false;
    resetRds(active);
  }

  // An ACK on stderr confirms the tune, not the contents of the MP3 pipe.
  // SEEK holds PCM at the producer until the session accepts a destination.
  resumeWfmAudio(sessionId: string, freqHz: number): boolean {
    const active = this.activeStream;
    if (!active || active.session.id !== sessionId || active.session.demodMode !== "wfm"
      || active.session.phase !== "running" || active.session.pendingFreqHz !== null
      || active.session.freqHz !== freqHz) return false;
    if (active.source === "simulator") return true;
    if (!active.hackrf.stdin?.writable) return false;
    active.hackrf.stdin.write(`LISTEN ${freqHz}\n`);
    this.suspendWfmRds(sessionId, false);
    return true;
  }

  /**
   * Retune the active audio stream to a new frequency without restarting any process.
   * Returns true if the command was sent, false if there is no compatible active stream.
   */
  retune(
    freqHz: number,
    label: string,
    mode?: AudioDemodMode,
    activityCapture?: ActivityCaptureRequestMeta | null,
    expectedSessionId?: string | null,
    intent: "tune" | "seek" | "survey" = "tune",
  ): boolean {
    if (!this.activeStream) return false;
    if (expectedSessionId && this.activeStream.session.id !== expectedSessionId) {
      return false;
    }
    if (mode && this.activeStream.session.demodMode !== mode) {
      return false;
    }
    if (
      activityCapture?.module
      && this.activeStream.captureContext
      && this.activeStream.captureContext.descriptor.module !== activityCapture.module
    ) {
      return false;
    }
    if (this.activeStream.session.pendingFreqHz !== null) {
      return false;
    }

    const previousDescriptor = this.activeStream.captureContext
      ? { ...this.activeStream.captureContext.descriptor }
      : null;
    const sameTarget =
      this.activeStream.session.freqHz === freqHz
      && this.activeStream.session.label === label
      && this.activeStream.session.pendingFreqHz === null
      && this.activeStream.session.pendingLabel === null;

    if (sameTarget && intent === "tune") {
      const shouldUpdatePendingSegment = Boolean(
        activityCapture
        && (
          (
            activityCapture.activityEventId !== null
            && activityCapture.activityEventId !== undefined
          )
          || (
            activityCapture.burstEventId !== null
            && activityCapture.burstEventId !== undefined
          )
        ),
      );
      this.updateCaptureDescriptor(activityCapture, label, freqHz, shouldUpdatePendingSegment);
      this.activeStream.retuneDescriptorRollback = null;
      this.activeStream.pendingRetuneDescriptor = null;
      return true;
    }

    const stdin = this.activeStream.source === "native" ? this.activeStream.hackrf.stdin : null;
    if (this.activeStream.source === "native" && !stdin?.writable) return false;

    this.activeStream.retuneDescriptorRollback = previousDescriptor;
    this.activeStream.pendingRetuneDescriptor = this.buildCaptureDescriptor(activityCapture, label, freqHz);

    if (this.activeStream.retuneTimer) {
      clearTimeout(this.activeStream.retuneTimer);
      this.activeStream.retuneTimer = null;
    }

    this.activeStream.session.phase = "retuning";
    this.activeStream.session.phaseSince = new Date().toISOString();
    this.activeStream.session.pendingFreqHz = freqHz;
    this.activeStream.session.pendingLabel = label;
    this.activeStream.telemetry = null;
    this.activeStream.session.telemetry = null;
    if (this.activeStream.source === "native" && this.activeStream.rds) {
      this.activeStream.rds.survey = intent === "survey";
      if (intent !== "tune") this.activeStream.rds.suspended = true;
    }
    resetRds(this.activeStream);
    if (stdin) {
      const command = intent === "tune" || this.activeStream.session.demodMode !== "wfm" ? "FREQ"
        : intent === "survey" ? "SURVEY" : "SEEK";
      stdin.write(`${command} ${freqHz}\n`);
    }

    // Native FM reports RETUNED or RETUNE_FAILED. Silence is not an ACK:
    // keep the target until the matching line arrives, even after 450 ms.
    if (this.activeStream.source !== "native" || this.activeStream.session.demodMode !== "wfm") {
      const sessionId = this.activeStream.session.id;
      this.activeStream.retuneTimer = setTimeout(() => {
        this.completeRetuneSuccess(sessionId, freqHz, label);
      }, RETUNE_SETTLE_MS);
    }

    return true;
  }

  private async startStreamInternal(
    request: StreamRequest,
    mode: AudioDemodMode,
    signal: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    if (hackrfDeviceService.getOwner()?.id === "usb-test") throw new Error("A USB throughput test is using the HackRF.");
    await aisRuntime.stop();
    await adsbRuntime.stop();

    // Wait for the previous hackrf process to exit and release the USB device before
    // spawning a new one — avoids the race where hackrf_open() fails on a busy device.
    await this.stopAndWait();

    if (isHackrfSimulatorEnabled()) {
      return this.startSimulatedStreamInternal(request, mode, signal);
    }

    const binaryPath = nativeBinaryPath();
    if (!existsSync(binaryPath)) {
      throw new Error("The native binary is missing. Run npm run build:native.");
    }
    if (!cachedFfmpegAvailable()) {
      throw new Error("ffmpeg is not available on this system.");
    }
    hackrfDeviceService.claim("audio", request.label);
    const observation = readUsbLink();
    const identity = captureDeviceIdentity(observation, getHackrfInfo(observation, true));

    const sessionId = `stream-${randomUUID()}`;
    const captureContext = this.buildCaptureContext(sessionId, request, mode, identity);
    const morsePcmDir = request.onMorsePcm ? mkdtempSync(path.join(os.tmpdir(), "hackrf-morse-")) : null;
    const morsePcmPath = morsePcmDir ? path.join(morsePcmDir, "demod.pcm") : null;
    const session: StreamSessionSnapshot = {
      id: sessionId,
      label: request.label,
      freqHz: request.freqHz,
      demodMode: mode,
      startedAt: new Date().toISOString(),
      phase: "starting",
      phaseSince: new Date().toISOString(),
      lna: request.lna,
      vga: request.vga,
      audioGain: request.audioGain,
      pendingLabel: null,
      pendingFreqHz: null,
      telemetry: null,
    };

    const hackrf = spawn(
      binaryPath,
      [
        "-f",
        String(request.freqHz),
        "-m",
        mode,
        "-r",
        String(AUDIO_SAMPLE_RATE_HZ),
        "-a",
        audioRateForMode(mode),
        "-l",
        String(request.lna),
        "-g",
        String(request.vga),
        "-G",
        request.audioGain.toFixed(2),
        "-R",
        String(TELEMETRY_REPORT_INTERVAL_MS),
        ...(captureContext ? ["-P", captureContext.capturePrefix] : []),
        ...(morsePcmPath ? ["-X", morsePcmPath] : []),
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    const ffmpeg = spawn(
      "ffmpeg",
      [
        "-hide_banner", "-loglevel", "error",
        // Disable input buffering so ffmpeg starts encoding immediately
        "-fflags", "nobuffer", "-probesize", "32", "-analyzeduration", "0",
        "-f", "s16le", "-ar", audioRateForMode(mode), "-ac", "1", "-i", "pipe:0",
        "-f", "mp3", "-b:a", "128k",
        // Flush each MP3 frame to the pipe without waiting for an output buffer to fill
        "-flush_packets", "1",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    if (!hackrf.stdout || !hackrf.stderr || !ffmpeg.stdin || !ffmpeg.stdout || !ffmpeg.stderr) {
      hackrf.kill("SIGTERM");
      ffmpeg.kill("SIGTERM");
      hackrfDeviceService.release("audio");
      throw new Error("Could not initialize the local audio pipeline.");
    }

    hackrf.stdout.pipe(ffmpeg.stdin);

    ffmpeg.stderr.setEncoding("utf8");
    ffmpeg.stderr.on("data", () => {});

    const activeStream: NativeActiveStream = {
      source: "native",
      rds: mode === "wfm" ? {
        decoder: new FmRdsDecoder(), epoch: 0, suspended: false, survey: false,
        reportPending: false, reported: null,
        disconnected: observation.link.state === "disconnected", stopping: false,
      } : null,
      session,
      telemetry: null,
      spectrum: null,
      hackrf,
      ffmpeg,
      morsePcmDir,
      morsePcmReader: null,
      retuneTimer: null,
      retuneDescriptorRollback: null,
      pendingRetuneDescriptor: null,
      captureContext,
    };
    this.activeStream = activeStream;
    this.attachTelemetry(hackrf.stderr, sessionId);

    if (morsePcmPath && request.onMorsePcm) {
      const consumePcm = () => {
        if (!existsSync(morsePcmPath) || this.activeStream?.session.id !== sessionId) {
          if (this.activeStream?.session.id === sessionId) setTimeout(consumePcm, 10);
          return;
        }
        const reader = createReadStream(morsePcmPath);
        activeStream.morsePcmReader = reader;
        let carry: Uint8Array = new Uint8Array(0);
        reader.on("data", (chunk) => {
          if (typeof chunk === "string") return;
          const data = carry.length > 0 ? Buffer.concat([carry, chunk]) : Buffer.from(chunk);
          const bytes = data.length - (data.length % 2);
          carry = bytes < data.length ? data.subarray(bytes) : Buffer.alloc(0);
          if (bytes === 0) return;
          const samples = new Float32Array(bytes / 2);
          for (let index = 0; index < samples.length; index += 1) {
            samples[index] = data.readInt16LE(index * 2) / 32768;
          }
          request.onMorsePcm?.(samples, Number(audioRateForMode(mode)));
        });
      };
      consumePcm();
    }

    const finalize = () => {
      if (this.activeStream?.session.id !== sessionId) return;
      if (activeStream.retuneTimer) {
        clearTimeout(activeStream.retuneTimer);
        activeStream.retuneTimer = null;
      }
      this.flushPendingCapture(sessionId);
      hackrf.stdout?.unpipe(ffmpeg.stdin);
      try { ffmpeg.stdin?.end(); } catch { /* already gone */ }
      this.killProcess(hackrf);
      this.killProcess(ffmpeg);
      activeStream.morsePcmReader?.destroy();
      if (activeStream.morsePcmDir) rmSync(activeStream.morsePcmDir, { recursive: true, force: true });
      this.activeStream = null;
      hackrfDeviceService.release("audio");
    };

    const requestStop = () => {
      if (this.activeStream?.session.id !== sessionId) {
        return;
      }

      if (activeStream.rds) {
        activeStream.rds.stopping = true;
        resetRds(activeStream);
      }
      hackrf.stdout?.unpipe(ffmpeg.stdin);
      try { ffmpeg.stdin?.end(); } catch { /* already gone */ }
      this.killProcess(ffmpeg);
      this.killProcess(hackrf);
    };

    signal.addEventListener("abort", requestStop, { once: true });
    hackrf.once("close", finalize);
    ffmpeg.once("close", requestStop);

    activeStream.session.phase = "running";
    activeStream.session.phaseSince = new Date().toISOString();

    return Readable.toWeb(ffmpeg.stdout) as ReadableStream<Uint8Array>;
  }

  private startSimulatedStreamInternal(
    request: StreamRequest,
    mode: AudioDemodMode,
    signal: AbortSignal,
  ): ReadableStream<Uint8Array> {
    if (signal.aborted) {
      throw new Error("The simulated stream was cancelled before it could start.");
    }

    hackrfDeviceService.claim("audio", `Simulator: ${request.label}`);

    const sessionId = `sim-stream-${Date.now()}`;
    const nowIso = new Date().toISOString();
    const session: StreamSessionSnapshot = {
      id: sessionId,
      label: request.label,
      freqHz: request.freqHz,
      demodMode: mode,
      startedAt: nowIso,
      phase: "running",
      phaseSince: nowIso,
      lna: request.lna,
      vga: request.vga,
      audioGain: request.audioGain,
      pendingLabel: null,
      pendingFreqHz: null,
      telemetry: null,
    };

    const cleanup = () => {
      const active = this.activeStream;
      if (!active || active.session.id !== sessionId || active.source !== "simulator") {
        return;
      }
      if (active.retuneTimer) {
        clearTimeout(active.retuneTimer);
        active.retuneTimer = null;
      }
      if (active.telemetryTimer) {
        clearInterval(active.telemetryTimer);
        active.telemetryTimer = null;
      }
      this.activeStream = null;
      hackrfDeviceService.release("audio");
    };

    const simulatedAudio = createSimulatedAudioStream({
      signal,
      mode,
      onMorsePcm: request.onMorsePcm,
      onClose: cleanup,
    });

    const updateTelemetry = () => {
      const active = this.activeStream;
      if (!active || active.session.id !== sessionId) {
        return;
      }
      const now = Date.now();
      const telemetry = createSimulatedTelemetry(active.session.freqHz, now);
      active.telemetry = telemetry;
      active.session.telemetry = telemetry;
      active.spectrum = createSimulatedSpectrumFrame(active.session.freqHz, mode, now);
    };

    const activeStream: SimulatedActiveStream = {
      source: "simulator",
      session,
      telemetry: null,
      spectrum: null,
      retuneTimer: null,
      retuneDescriptorRollback: null,
      pendingRetuneDescriptor: null,
      captureContext: null,
      telemetryTimer: null,
      closeAudio: simulatedAudio.close,
    };
    this.activeStream = activeStream;
    updateTelemetry();
    activeStream.telemetryTimer = setInterval(updateTelemetry, TELEMETRY_REPORT_INTERVAL_MS);

    return simulatedAudio.stream;
  }

  // A read of the owned stream only: no USB/hackrf_info probes for telemetry.
  peekActiveStream(): Pick<StreamSessionSnapshot, "id" | "phase"> | null {
    return this.activeStream ? this.activeStream.session : null;
  }

  private activeSnapshot(): StreamSessionSnapshot | null {
    if (!this.activeStream) {
      return null;
    }

    return {
      ...this.activeStream.session,
      telemetry: this.activeStream.telemetry,
    };
  }

  getSpectrumFeed(): SpectrumFeedSnapshot {
    if (this.activeStream) {
      const simulated = this.activeStream.source === "simulator";
      return {
        frame: this.activeStream.spectrum,
        message: this.activeStream.spectrum
          ? simulated
            ? "Simulated RF spectrum from the virtual HackRF audio stream."
            : "Live RF spectrum from the current HackRF audio stream."
          : simulated
            ? "Simulator stream is running. Waiting for the first generated spectrum frame."
            : "The stream is running. Waiting for the first spectrum frame.",
        owner: "audio",
        state: this.activeStream.spectrum ? "ready" : "waiting",
        stream: {
          demodMode: this.activeStream.session.demodMode,
          freqHz: this.activeStream.session.freqHz,
          label: this.activeStream.session.label,
          phase: this.activeStream.session.phase,
        },
      };
    }

    const owner = hackrfDeviceService.getOwner();
    if (owner?.id === "ais") {
      const runtime = aisRuntime.getStatus();
      const frame = aisRuntime.getSpectrumFrame();
      const state = frame ? "ready" : runtime.state === "running" || runtime.state === "starting" ? "waiting" : "blocked";

      return {
        frame,
        message: frame
          ? "Live RF spectrum from the current AIS decoder band."
          : runtime.state === "starting"
            ? "AIS decoder is starting. Waiting for the first spectrum frame."
            : "AIS decoder is running. Waiting for the first spectrum frame.",
        owner: "ais",
        state,
        stream: {
          demodMode: null,
          freqHz: frame?.centerFreqHz ?? runtime.centerFreqHz,
          label: "AIS live decoder",
          phase: runtime.state === "starting" ? "starting" : "running",
        },
      };
    }

    if (owner?.id === "adsb") {
      return {
        frame: null,
        message: `${owner.label} is using the HackRF. Stop it to inspect the shared spectrum dock.`,
        owner: "adsb",
        state: "blocked",
        stream: null,
      };
    }

    return {
      frame: null,
      message: "Start an FM, PMR, AIRBAND, MARITIME, or AIS stream to populate the live spectrum dock.",
      owner: owner?.id === "usb-test" ? null : owner?.id ?? null,
      state: "idle",
      stream: null,
    };
  }

  private buildCaptureContext(
    sessionId: string,
    request: StreamRequest,
    mode: AudioDemodMode,
    device: StreamCaptureContext["device"],
  ): StreamCaptureContext | null {
    if (!request.activityCapture) {
      return null;
    }


    return {
      capturePrefix: capturePrefixForSession(request.activityCapture.module, sessionId),
      descriptor: {
        module: request.activityCapture.module,
        mode: request.activityCapture.mode,
        activityEventId: request.activityCapture.activityEventId ?? null,
        burstEventId: request.activityCapture.burstEventId ?? null,
        bandId: request.activityCapture.bandId ?? null,
        channelId: request.activityCapture.channelId ?? null,
        channelNumber: request.activityCapture.channelNumber ?? null,
        channelNotes: request.activityCapture.channelNotes ?? null,
        squelch: request.activityCapture.squelch ?? null,
        sourceMode: request.activityCapture.sourceMode ?? null,
        gpsdFallbackMode: request.activityCapture.gpsdFallbackMode ?? null,
        sourceStatus: request.activityCapture.sourceStatus ?? null,
        sourceDetail: request.activityCapture.sourceDetail ?? null,
        regionId: request.activityCapture.regionId ?? null,
        regionName: request.activityCapture.regionName ?? null,
        countryId: request.activityCapture.countryId ?? null,
        countryCode: request.activityCapture.countryCode ?? null,
        countryName: request.activityCapture.countryName ?? null,
        cityId: request.activityCapture.cityId ?? null,
        cityName: request.activityCapture.cityName ?? null,
        resolvedLatitude: request.activityCapture.resolvedLatitude ?? null,
        resolvedLongitude: request.activityCapture.resolvedLongitude ?? null,
        label: request.label,
        freqHz: request.freqHz,
        demodMode: mode,
      },
      device,
      rf: {
        lna: request.lna,
        vga: request.vga,
        audioGain: request.audioGain,
      },
      onCapturePersisted: request.onCapturePersisted,
      pendingSegment: null,
    };
  }

  private attachTelemetry(stderr: NodeJS.ReadableStream, sessionId: string): void {
    let buffer = "";
    let bufferRdsEpoch: number | undefined;
    const source = () => {
      const active = this.activeStream;
      return active?.source === "native" && active.session.id === sessionId && active.hackrf.stderr === stderr
        ? active : null;
    };
    stderr.setEncoding("utf8");
    stderr.on("data", (chunk: string) => {
      const hadPartialLine = buffer.length !== 0;
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";

      for (const [index, line] of lines.entries()) {
        const group = RDS_RE.exec(line);
        if (group || /^\s*RDS\b/.test(line)) {
          if (!group) continue; // Malformed RDS must not fall through to ordinary telemetry.
          const active = source();
          const rds = active && (listeningRds(active) ?? listeningRds(active, true));
          const freqHz = Number(group[1]);
          // A partial line cannot span a control boundary, even if the tuner
          // returns to its former frequency before the line is completed.
          if (active && rds && freqHz >= FM_LOW && freqHz <= FM_HIGH && freqHz === active.session.freqHz &&
            (!hadPartialLine || index !== 0 || bufferRdsEpoch === rds.epoch)) {
            const blocks = group[2].split(",").map((word) => Number.parseInt(word, 16));
            // A rejected group neither arms the report nor cancels a valid group in it.
            if (rds.decoder.ingest(blocks, Date.now())) rds.reportPending = true;
          }
          continue;
        }
        const match = LEVEL_RE.exec(line);
        if (match && this.activeStream?.session.id === sessionId) {
          const telemetry = {
            rms: Number.parseFloat(match[1]),
            peak: Number.parseFloat(match[2]),
            rf: Number.parseFloat(match[3]),
            ...(match[4] ? { clipped: Number(match[4]), samples: Number(match[5]) } : {}),
            updatedAt: new Date().toISOString(),
          };
          this.activeStream.telemetry = telemetry;
          this.noteCaptureTelemetry(sessionId, telemetry);
          continue;
        }

        const spectrum = parseSpectrumFrameLine(line);
        if (spectrum && this.activeStream?.session.id === sessionId) {
          this.activeStream.spectrum = spectrum;
          const active = source();
          const rds = active && (listeningRds(active) ?? listeningRds(active, true));
          if (active && rds) {
            rds.reported = null;
            if (rds.reportPending && spectrum.centerFreqHz === active.session.freqHz &&
              spectrum.wfmOffsetHz !== undefined) {
              const decoded = rds.decoder.snapshot(spectrum.centerFreqHz, Date.now());
              if (decoded) {
                const { freqHz, updatedAt, pi, ps, alternativeFrequenciesHz } = decoded;
                rds.reported = { frame: spectrum, fields: { freqHz, updatedAt, pi, ps, alternativeFrequenciesHz } };
              }
            }
            rds.reportPending = false;
          }
          continue;
        }

        const recordingOpenWav = RECORDING_OPEN_WAV_RE.exec(line);
        if (recordingOpenWav) {
          this.noteCapturePath(sessionId, "audio", recordingOpenWav[1]);
          continue;
        }

        const recordingOpenIq = RECORDING_OPEN_IQ_RE.exec(line);
        if (recordingOpenIq) {
          this.noteCapturePath(sessionId, "raw_iq", recordingOpenIq[1]);
          continue;
        }

        const recordingSavedWav = RECORDING_SAVED_WAV_RE.exec(line);
        if (recordingSavedWav) {
          this.noteSavedCapturePath(sessionId, "audio", recordingSavedWav[1]);
          continue;
        }

        const recordingSavedIq = RECORDING_SAVED_IQ_RE.exec(line);
        if (recordingSavedIq) {
          this.noteSavedCapturePath(sessionId, "raw_iq", recordingSavedIq[1]);
          continue;
        }

        const retuned = RETUNED_RE.exec(line);
        if (retuned && this.activeStream?.session.id === sessionId) {
          const targetFreqHz = Math.round(Number.parseFloat(retuned[1]) * 1_000_000);
          if (this.activeStream.session.pendingFreqHz !== targetFreqHz) {
            continue;
          }
          const pendingLabel = this.activeStream.session.pendingLabel ?? this.activeStream.session.label;
          this.completeRetuneSuccess(sessionId, targetFreqHz, pendingLabel);
          continue;
        }

        const retuneFailed = RETUNE_FAILED_RE.exec(line);
        if (retuneFailed && this.activeStream?.session.id === sessionId) {
          const targetFreqHz = Math.round(Number.parseFloat(retuneFailed[1]) * 1_000_000);
          if (this.activeStream.session.pendingFreqHz !== targetFreqHz) {
            continue;
          }
          this.completeRetuneFailure(sessionId);
        }
      }
      if (!hadPartialLine || lines.length) bufferRdsEpoch = source()?.rds?.epoch;
    });
  }

  isRecording(streamId: string | null): boolean {
    if (!streamId || this.activeStream?.session.id !== streamId) return false;
    const segment = this.activeStream.captureContext?.pendingSegment;
    return !!segment && Boolean(
      (segment.audioPath && !segment.savedAudioPath) || (segment.iqPath && !segment.savedIqPath),
    );
  }

  private noteCapturePath(
    sessionId: string,
    kind: "audio" | "raw_iq",
    absolutePath: string,
  ): void {
    if (this.activeStream?.session.id !== sessionId || !this.activeStream.captureContext) {
      return;
    }

    const context = this.activeStream.captureContext;
    const pending = context.pendingSegment ?? createPendingSegment(context.descriptor);

    if (kind === "audio") {
      pending.audioPath = absolutePath;
    } else {
      pending.iqPath = absolutePath;
    }

    const telemetry = this.activeStream.telemetry;
    if (telemetry) {
      pending.rmsSum += telemetry.rms;
      pending.rmsCount += 1;
      pending.rmsPeak = Math.max(pending.rmsPeak ?? 0, telemetry.rms);
      pending.peakPeak = Math.max(pending.peakPeak ?? 0, telemetry.peak);
      pending.rfPeak = Math.max(pending.rfPeak ?? 0, telemetry.rf);
    }

    context.pendingSegment = pending;
  }

  private noteSavedCapturePath(
    sessionId: string,
    kind: "audio" | "raw_iq",
    absolutePath: string,
  ): void {
    if (this.activeStream?.session.id !== sessionId || !this.activeStream.captureContext) {
      return;
    }

    const context = this.activeStream.captureContext;
    const pending = context.pendingSegment ?? createPendingSegment(context.descriptor);

    if (kind === "audio") {
      pending.savedAudioPath = absolutePath;
      pending.audioPath = pending.audioPath ?? absolutePath;
    } else {
      pending.savedIqPath = absolutePath;
      pending.iqPath = pending.iqPath ?? absolutePath;
    }

    if (pending.finalizeTimer) {
      clearTimeout(pending.finalizeTimer);
    }

    pending.finalizeTimer = setTimeout(() => {
      try {
        this.persistPendingCapture(sessionId);
      } catch (err) {
        console.error("[hackrf] Failed to persist captured activity:", err);
      }
    }, CAPTURE_FINALIZE_SETTLE_MS);

    context.pendingSegment = pending;
  }

  private noteCaptureTelemetry(
    sessionId: string,
    telemetry: SignalLevelTelemetry,
  ): void {
    if (this.activeStream?.session.id !== sessionId || !this.activeStream.captureContext?.pendingSegment) {
      return;
    }

    const pending = this.activeStream.captureContext.pendingSegment;
    pending.rmsSum += telemetry.rms;
    pending.rmsCount += 1;
    pending.rmsPeak = Math.max(pending.rmsPeak ?? 0, telemetry.rms);
    pending.peakPeak = Math.max(pending.peakPeak ?? 0, telemetry.peak);
    pending.rfPeak = Math.max(pending.rfPeak ?? 0, telemetry.rf);
  }

  private persistPendingCapture(sessionId: string): void {
    if (this.activeStream?.session.id !== sessionId || !this.activeStream.captureContext?.pendingSegment) {
      return;
    }

    const context = this.activeStream.captureContext;
    const pending = context.pendingSegment;
    if (!pending) {
      return;
    }
    context.pendingSegment = null;

    if (pending.finalizeTimer) {
      clearTimeout(pending.finalizeTimer);
    }

    if (!pending.savedAudioPath && !pending.savedIqPath) {
      return;
    }

    const captureSessionId = persistCapturedActivity({
      module: pending.descriptor.module,
      mode: pending.descriptor.mode,
      activityEventId: pending.descriptor.activityEventId,
      burstEventId: pending.descriptor.burstEventId,
      label: pending.descriptor.label,
      freqHz: pending.descriptor.freqHz,
      demodMode: pending.descriptor.demodMode,
      bandId: pending.descriptor.bandId,
      channelId: pending.descriptor.channelId,
      channelNumber: pending.descriptor.channelNumber,
      startedAtMs: pending.startedAtMs,
      endedAtMs: Date.now(),
      rmsAvg: pending.rmsCount > 0 ? pending.rmsSum / pending.rmsCount : null,
      rmsPeak: pending.rmsPeak,
      rfPeak: pending.rfPeak,
      squelch: pending.descriptor.squelch ?? null,
      audioAbsolutePath: pending.savedAudioPath ?? pending.audioPath,
      iqAbsolutePath: pending.savedIqPath ?? pending.iqPath,
      deviceLabel: context.device.label,
      deviceSerial: context.device.serial,
      location: {
        sourceMode: pending.descriptor.sourceMode ?? null,
        gpsdFallbackMode: pending.descriptor.gpsdFallbackMode ?? null,
        sourceStatus: pending.descriptor.sourceStatus ?? null,
        sourceDetail: pending.descriptor.sourceDetail ?? null,
        catalogScope: {
          regionId: pending.descriptor.regionId ?? null,
          regionName: pending.descriptor.regionName ?? null,
          countryId: pending.descriptor.countryId ?? null,
          countryCode: pending.descriptor.countryCode ?? null,
          countryName: pending.descriptor.countryName ?? null,
          cityId: pending.descriptor.cityId ?? null,
          cityName: pending.descriptor.cityName ?? null,
        },
        resolvedPosition:
          pending.descriptor.resolvedLatitude !== null && pending.descriptor.resolvedLongitude !== null
            ? {
              latitude: pending.descriptor.resolvedLatitude,
              longitude: pending.descriptor.resolvedLongitude,
            }
            : null,
      },
      metadata: {
        captureSource: "native-activity",
        sessionId,
        streamId: sessionId,
        burstEventId: pending.descriptor.burstEventId,
        channel: {
          label: pending.descriptor.label,
          bandId: pending.descriptor.bandId,
          channelId: pending.descriptor.channelId,
          channelNumber: pending.descriptor.channelNumber,
          notes: pending.descriptor.channelNotes,
        },
        rf: {
          ...context.rf,
          squelch: pending.descriptor.squelch ?? null,
        },
        segmentMetrics: {
          rmsAvg: pending.rmsCount > 0 ? pending.rmsSum / pending.rmsCount : null,
          rmsPeak: pending.rmsPeak,
          audioPeak: pending.peakPeak,
          rfPeak: pending.rfPeak,
          telemetrySamples: pending.rmsCount,
        },
        device: context.device,
        sourceContext: {
          sourceMode: pending.descriptor.sourceMode ?? null,
          gpsdFallbackMode: pending.descriptor.gpsdFallbackMode ?? null,
          sourceStatus: pending.descriptor.sourceStatus ?? null,
          sourceDetail: pending.descriptor.sourceDetail ?? null,
        },
      },
    });
    if (captureSessionId && pending.descriptor.module === "morse") {
      this.activeStream?.captureContext?.onCapturePersisted?.(captureSessionId);
    }
  }

  private stopAndWait(): Promise<void> {
    if (!this.activeStream) return Promise.resolve();

    if (this.activeStream.source === "simulator") {
      const active = this.activeStream;
      if (active.retuneTimer) {
        clearTimeout(active.retuneTimer);
        active.retuneTimer = null;
      }
      if (active.telemetryTimer) {
        clearInterval(active.telemetryTimer);
        active.telemetryTimer = null;
      }
      active.closeAudio();
      this.activeStream = null;
      hackrfDeviceService.release("audio");
      return Promise.resolve();
    }

    const activeNative = this.activeStream;
    if (activeNative.rds) {
      activeNative.rds.stopping = true;
      resetRds(activeNative);
    }
    const { hackrf, ffmpeg, retuneTimer, captureContext } = activeNative;
    const sessionId = activeNative.session.id;

    if (retuneTimer) {
      clearTimeout(retuneTimer);
    }

    if (captureContext?.pendingSegment?.finalizeTimer) {
      clearTimeout(captureContext.pendingSegment.finalizeTimer);
      captureContext.pendingSegment.finalizeTimer = null;
    }
    activeNative.morsePcmReader?.destroy();
    if (activeNative.morsePcmDir) rmSync(activeNative.morsePcmDir, { recursive: true, force: true });

    return Promise.all([
      terminateChildProcess(hackrf, 150),
      terminateChildProcess(ffmpeg, 150),
    ]).then(() => {
      if (this.activeStream?.session.id === sessionId) {
        this.flushPendingCapture(sessionId);
        this.activeStream = null;
        hackrfDeviceService.release("audio");
      }
    });
  }

  private killProcess(processRef: ReturnType<typeof spawn>): void {
    void terminateChildProcess(processRef, 150);
  }
}

declare global {
  var __hackrfWebUiService: HackRFService | undefined;
}

export const hackrfService =
  global.__hackrfWebUiService ?? new HackRFService();

global.__hackrfWebUiService = hackrfService;
