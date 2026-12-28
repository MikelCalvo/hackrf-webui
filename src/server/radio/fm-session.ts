import { randomUUID } from "node:crypto";

import type {
  CreateFmSessionRequest,
  FmSessionSnapshot,
  RadioSessionFmStation,
  RadioSessionSnapshot,
  UpdateFmSessionRequest,
} from "@/lib/radio-session";
import type { FmScan, FmSite } from "@/lib/fm-survey";
import { LOCAL_FM_SITE } from "@/lib/fm-site";
import { recordFmObservation, saveFmScan } from "@/server/fm-history";
import { FmBandSurvey, FmEvidence } from "./fm-band-survey";
import { findFmSignal } from "@/lib/reception-quality";
import type { SpectrumFrame, StreamSessionSnapshot } from "@/lib/types";
import { stationFromTune } from "@/lib/station-library";
import { recordConfirmedStation } from "@/server/station-library";
import { hackrfService } from "@/server/hackrf";
import { AudioBroker } from "@/server/radio/audio-broker";
import type { RadioEventBus } from "@/server/radio/event-bus";
import type { RadioSessionStore } from "@/server/radio/session-store";

const FM_TELEMETRY_POLL_MS = 300;
const FM_RETUNE_NOTICE_MS = 5_000;
const SEARCH_LIMIT_MS = 20_000;
const hzOf = (station: RadioSessionFmStation) => Math.round(station.freqMhz * 1_000_000);

type Search = {
  origin: RadioSessionFmStation;
  direction: 1 | -1;
  deadline: number;
  windowStart: number;
  frames: SpectrumFrame[];
  audioHeld: boolean;
  stage: "measure" | "select" | "cancel" | "restore";
};

function nowIso(): string {
  return new Date().toISOString();
}

function cloneStation(station: RadioSessionFmStation | null): RadioSessionFmStation | null {
  return station ? { ...station } : null;
}

function sameStation(left: RadioSessionFmStation | null, right: RadioSessionFmStation | null): boolean {
  return !!left && !!right && left.id === right.id && Math.abs(left.freqMhz - right.freqMhz) < 0.000001;
}

function sameControls(
  left: CreateFmSessionRequest["controls"],
  right: CreateFmSessionRequest["controls"],
): boolean {
  return (
    left.lna === right.lna
    && left.vga === right.vga
    && Math.abs(left.audioGain - right.audioGain) < 0.001
  );
}

function streamLabel(station: RadioSessionFmStation): string {
  return station.name || `${station.freqMhz.toFixed(1)} MHz`;
}

export class FmSession {
  readonly id = `fm-${randomUUID()}`;

  private readonly audioBroker = new AudioBroker();

  private readonly createdAt = nowIso();

  private updatedAt = this.createdAt;

  private state: FmSessionSnapshot["state"] = "starting";

  private streamId: string | null = null;

  private activeStation: RadioSessionFmStation | null = null;

  private pendingStation: RadioSessionFmStation | null = null;
  private awaitingStartupSamples: RadioSessionFmStation | null = null;

  private retuneStartedAt: number | null = null;

  private telemetry: FmSessionSnapshot["telemetry"] = null;

  private spectrum: FmSessionSnapshot["spectrum"] = null;

  private survey: FmBandSurvey | null = null;
  private scanMessage = "";
  private site: FmSite;
  private evidence = new FmEvidence();
  private lastReading: { at: number; identity: string } | null = null;
  private search: Search | null = null;
  private seekMessage = "";
  private lastError: string | null = null;

  private stopped = false;

  private abortController: AbortController | null = null;

  private readerSeq = 0;

  private tickTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly request: CreateFmSessionRequest,
    private readonly store: RadioSessionStore,
    private readonly events: RadioEventBus,
  ) { this.site = request.site ?? LOCAL_FM_SITE; }

  // The HTTP stream can outlive the UI that opened it. One gate governs
  // both the advertised state and every packet delivered to existing readers.
  private get audioAvailable(): boolean {
    return !this.stopped && !this.survey && !this.search && !this.pendingStation && this.streamId !== null && this.state === "active";
  }

  private get rds(): FmSessionSnapshot["rds"] {
    if (!this.audioAvailable || !this.streamId || !this.activeStation) return null;
    return hackrfService.getWfmRds(this.streamId, hzOf(this.activeStation));
  }

  private buildSnapshot(message: string): FmSessionSnapshot {
    return {
      id: this.id,
      kind: "fm",
      module: "fm",
      state: this.state,
      startedAt: this.createdAt,
      updatedAt: this.updatedAt,
      controls: this.request.controls,
      activeStation: cloneStation(this.activeStation),
      pendingStation: cloneStation(this.pendingStation),
      streamId: this.streamId,
      rds: this.rds,
      site: this.site,
      scan: this.survey?.progress ?? null,
      scanMessage: this.scanMessage,
      telemetry: this.telemetry,
      spectrum: this.spectrum,
      seeking: this.state === "error" ? null : this.search?.direction ?? null,
      seekMessage: this.seekMessage,
      audioAvailable: this.audioAvailable,
      message,
      lastError: this.lastError,
    };
  }

  private publishSnapshot(message: string): void {
    this.updatedAt = nowIso();
    const snapshot = this.buildSnapshot(message);
    this.store.set(snapshot);
    this.events.publish({
      type: "snapshot",
      sessionId: this.id,
      snapshot,
    });
  }

  private publishError(message: string, recoverable = false): void {
    if (this.survey) this.saveSurvey("failed", message);
    // The outstanding native command is still live even if the client
    // hasn't cancelled yet. A late ACK can only restore, never select.
    if (this.search && this.retuneStartedAt !== null) {
      if (this.search.stage !== "restore") this.search.stage = "cancel";
      // lastError holds the retry prompt only while confirmation is missing.
      this.seekMessage ||= "FM search stopped.";
    } else {
      this.search = null;
    }
    if (!recoverable) {
      this.lastError = message;
      this.state = "error";
    }
    this.updatedAt = nowIso();
    const snapshot = this.buildSnapshot(message);
    this.store.set(snapshot);
    this.events.publish({
      type: "session-error",
      sessionId: this.id,
      message,
      snapshot,
    });
  }

  getSnapshot(): FmSessionSnapshot {
    const snapshot = this.store.get(this.id);
    if (snapshot?.kind === "fm") {
      // Do not serve expired or retired RDS between telemetry polls.
      return { ...snapshot, rds: this.rds };
    }
    return this.buildSnapshot("FM session is initializing.");
  }

  createAudioStream(): ReadableStream<Uint8Array> {
    return this.audioBroker.createStream();
  }

  async start(): Promise<void> {
    await this.startStation(this.request.station, true);
    this.tickTimer = setInterval(() => this.tick(), FM_TELEMETRY_POLL_MS);
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }

    this.stopped = true;
    if (this.survey) this.saveSurvey("cancelled", "FM scan stopped.");
    this.search = null;
    this.state = "stopping";
    this.publishSnapshot("Stopping FM session.");

    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }

    this.readerSeq += 1;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    await hackrfService.stopStream();

    this.audioBroker.close();
    this.state = "stopped";
    this.streamId = null;
    this.pendingStation = null;
    this.awaitingStartupSamples = null;
    this.activeStation = null;
    this.telemetry = null;
    this.spectrum = null;
  }

  async update(patch: UpdateFmSessionRequest): Promise<RadioSessionSnapshot> {
    if (this.stopped) {
      throw new Error("FM session is already stopped.");
    }

    if (patch.scan === "cancel") {
      this.survey?.cancel();
      if (this.survey) this.publishSnapshot("Returning to the original FM station.");
      return this.getSnapshot();
    }
    if (this.survey) throw new Error("Cancel the FM scan before changing the receiver.");
    if (patch.scan === "start") {
      const { activeStream: stream, usbLink } = hackrfService.getStatus();
      if (this.search || this.state !== "active" || this.pendingStation || !this.activeStation || !stream ||
        stream.id !== this.streamId || stream.freqHz !== hzOf(this.activeStation) || stream.demodMode !== "wfm" ||
        stream.phase !== "running" || stream.pendingFreqHz !== null || usbLink?.state === "disconnected") {
        throw new Error("Wait for an active FM station before starting a scan.");
      }
      this.resetEvidence();
      this.seekMessage = this.scanMessage = "";
      this.spectrum = this.telemetry = null;
      this.survey = new FmBandSurvey(this.site, stream.id, stream.freqHz, stream.label);
      this.handleSurvey(this.survey.move());
      return this.getSnapshot();
    }

    if (patch.seek !== undefined) {
      if (patch.seek === 0) {
        if (this.search && this.search.stage !== "restore") {
          this.search.stage = "cancel";
          this.seekMessage = "Search cancelled.";
          if (!this.pendingStation) this.restoreOrigin();
        }
      } else {
        if (this.search || this.state !== "active" || !this.activeStation || this.pendingStation) {
          throw new Error("Wait for an active FM station before seeking.");
        }
        const now = Date.now();
        this.resetEvidence();
        this.search = { origin: this.activeStation, direction: patch.seek, deadline: now + SEARCH_LIMIT_MS,
          windowStart: now, frames: [], audioHeld: false, stage: "measure" };
        hackrfService.suspendWfmRds(this.streamId, true);
        this.seekMessage = "";
      }
      this.publishSnapshot(this.lastError || (this.search ? "Searching FM…" : this.seekMessage));
      return this.getSnapshot();
    }
    if (this.state === "error" && !patch.station) throw new Error("Select a station before changing gain.");
    if (this.search && !patch.station) throw new Error("Cancel the FM search before changing gain.");
    // A manual selection supersedes an outstanding search. Retire that
    // stream instead of settling its ACK as a new manual listening choice.
    const replaceSearch = !!this.search && (this.search.audioHeld || !!this.pendingStation ||
      !sameStation(this.activeStation, this.search.origin));
    if (this.search && !replaceSearch) hackrfService.suspendWfmRds(this.streamId, false);
    this.search = null;
    this.seekMessage = "";
    // A native acknowledgement can arrive between two updates, before tick().
    // Reconcile it before comparing the target or overwriting the rollback station.
    if (this.pendingStation && !replaceSearch) this.settleRetune(hackrfService.getStatus().activeStream);
    const nextControls = patch.controls ?? this.request.controls;
    const nextStation = patch.station ?? this.request.station;
    const controlsChanged = !sameControls(nextControls, this.request.controls);
    const stationChanged = !sameStation(nextStation, this.request.station);

    this.request.site = patch.site ?? this.request.site;
    this.request.controls = nextControls;
    this.request.station = nextStation;

    // Repeating a timed-out command must replace the unconfirmed native
    // stream: its eventual reply cannot be attributed to a second command.
    const retry = replaceSearch || (this.state === "error" && !!patch.station);
    if (!controlsChanged && !stationChanged && !retry) {
      if (!this.pendingStation) {
        if (this.request.site && this.request.site.key !== this.site.key) {
          this.site = this.request.site;
          this.resetEvidence();
          hackrfService.suspendWfmRds(this.streamId, true);
          hackrfService.suspendWfmRds(this.streamId, false);
        }
        this.publishSnapshot(`${streamLabel(this.request.station)} remains on air.`);
      }
      return this.getSnapshot();
    }

    await this.startStation(nextStation, controlsChanged || retry);
    return this.getSnapshot();
  }

  private buildMessage(station: RadioSessionFmStation): string {
    if (this.state === "tuning") {
      return `Retuning FM to ${streamLabel(station)}.`;
    }
    if (this.state === "starting") {
      return `Starting FM on ${streamLabel(station)}.`;
    }
    return `${streamLabel(station)} is on air.`;
  }

  private async startNativeStream(
    station: RadioSessionFmStation,
    signal: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    return hackrfService.startWfmStream(
      {
        label: streamLabel(station),
        freqHz: Math.round(station.freqMhz * 1_000_000),
        lna: this.request.controls.lna,
        vga: this.request.controls.vga,
        audioGain: this.request.controls.audioGain,
      },
      signal,
    );
  }

  private recordStartupOnSamples(stream: StreamSessionSnapshot | null): void {
    const station = this.awaitingStartupSamples;
    // Native startup sets phase=running when it spawns the pipeline, before it has received any samples.
    if (!station || !stream?.telemetry || stream.id !== this.streamId || stream.phase !== "running" ||
      stream.pendingFreqHz !== null || stream.demodMode !== "wfm" || stream.freqHz !== Math.round(station.freqMhz * 1_000_000)) return;
    this.awaitingStartupSamples = null;
    recordConfirmedStation(stationFromTune({ kind: "fm", station }));
  }

  private async startStation(station: RadioSessionFmStation, forceRestart: boolean): Promise<void> {
    if (this.stopped) {
      return;
    }

    this.lastError = null;
    this.resetEvidence();
    this.spectrum = null;
    this.telemetry = null;
    this.retuneStartedAt = null;
    this.pendingStation = station;
    this.awaitingStartupSamples = null;
    this.activeStation = forceRestart ? station : this.activeStation;
    this.state = forceRestart ? "starting" : "tuning";
    this.publishSnapshot(this.buildMessage(station));

    const activeStream = hackrfService.getStatus().activeStream;
    const canRetuneInPlace = !forceRestart
      && !!activeStream
      && activeStream.id === this.streamId
      && activeStream.demodMode === "wfm"
      && activeStream.phase === "running"
      && activeStream.pendingFreqHz === null
      && activeStream.lna === this.request.controls.lna
      && activeStream.vga === this.request.controls.vga
      && Math.abs(activeStream.audioGain - this.request.controls.audioGain) < 0.001;

    if (canRetuneInPlace && this.streamId) {
      const ok = hackrfService.retune(
        Math.round(station.freqMhz * 1_000_000),
        streamLabel(station),
        "wfm",
        null,
        this.streamId,
      );
      if (ok) {
        this.retuneStartedAt = Date.now();
        return;
      }
    }

    this.readerSeq += 1;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }

    const abortController = new AbortController();
    this.abortController = abortController;

    try {
      const stream = await this.startNativeStream(station, abortController.signal);
      const hardware = hackrfService.getStatus();
      this.streamId = hardware.activeStream?.id ?? null;
      this.pendingStation = null;
      this.activeStation = station;
      this.state = "active";
      this.site = this.request.site ?? LOCAL_FM_SITE;
      this.awaitingStartupSamples = station;
      this.recordStartupOnSamples(hardware.activeStream);
      this.publishSnapshot(this.buildMessage(station));
      void this.drainAudioStream(stream, this.readerSeq);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not start the FM session.";
      this.publishError(message);
      throw error instanceof Error ? error : new Error(message);
    }
  }

  private async drainAudioStream(stream: ReadableStream<Uint8Array>, readerToken: number): Promise<void> {
    const reader = stream.getReader();
    try {
      while (!this.stopped && readerToken === this.readerSeq) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        // Drain even when muted, so probe data cannot accumulate for replay.
        // A restart can also retire this reader while read() is pending.
        if (readerToken === this.readerSeq && this.audioAvailable && value?.byteLength) {
          this.audioBroker.broadcast(value);
        }
      }
    } catch (error) {
      if (!this.stopped && readerToken === this.readerSeq) {
        this.publishError(error instanceof Error ? error.message : "FM audio source failed.");
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore reader cancellation failures.
      }
    }
  }

  // Search only moves an already-owned, idle WFM stream. A failed in-place
  // command must never take the manual tune fallback of starting a new stream.
  private moveSearch(target: RadioSessionFmStation) {
    if (!this.streamId || !hackrfService.retune(hzOf(target), streamLabel(target), "wfm", null, this.streamId, "seek")) {
      if (this.search?.stage === "restore") return this.failRestore();
      this.seekMessage = "FM search stopped: the receiver is not ready.";
      this.restoreOrigin();
      return;
    }
    // Keep the requested station at the origin until selection succeeds.
    if (this.search) this.search.audioHeld = true;
    this.pendingStation = target;
    this.state = "tuning";
    this.retuneStartedAt = Date.now();
    this.telemetry = this.spectrum = null;
    this.publishSnapshot(this.buildMessage(target));
  }

  private failRestore() {
    this.seekMessage = "Could not restore the original frequency. Select a station to retry or stop the receiver.";
    this.publishError(this.seekMessage);
  }

  private resumeSearchAudio(station: RadioSessionFmStation): boolean {
    if (!this.search) return true;
    if (!this.search.audioHeld) {
      hackrfService.suspendWfmRds(this.streamId, false);
      return true;
    }
    if (this.streamId && hackrfService.resumeWfmAudio(this.streamId, hzOf(station))) return true;
    this.seekMessage = "Could not resume FM audio. Select a station to retry or stop the receiver.";
    this.publishError(this.seekMessage);
    return false;
  }

  private restoreOrigin() {
    const search = this.search;
    if (!search || this.pendingStation) return;
    if (sameStation(this.activeStation, search.origin)) {
      if (!this.resumeSearchAudio(search.origin)) return;
      this.search = null;
      this.publishSnapshot(this.seekMessage);
      return;
    }
    search.stage = "restore";
    this.moveSearch(search.origin);
  }

  private measureWindow() {
    const search = this.search;
    if (!search || !this.activeStation || this.pendingStation) return;
    const now = Date.now();
    const origin = hzOf(search.origin);
    const hz = hzOf(this.activeStation);
    const frame = this.spectrum;
    if (frame && frame.centerFreqHz === hz && Date.parse(frame.updatedAt) >= search.windowStart + 200
      && frame.updatedAt !== search.frames.at(-1)?.updatedAt) search.frames.push(frame);
    if (now < search.deadline && search.frames.length < 3 && now - search.windowStart < 1500) return;
    const target = findFmSignal(search.frames, hz, search.direction, now, origin);
    if (target !== null && now < search.deadline) {
      search.stage = "select";
      this.moveSearch({ id: `dial:${target}`, name: `FM ${(target / 1e6).toFixed(2)}`, freqMhz: target / 1e6 });
      return;
    }
    const edge = search.direction > 0 ? 108_000_000 : 64_000_000;
    if (now >= search.deadline || Math.abs(edge - hz) <= 700_000) {
      this.seekMessage = "No signal confirmed in this search. Try another part of the band.";
      this.restoreOrigin();
      return;
    }
    const probe = hz + search.direction * Math.min(1_200_000, Math.abs(edge - hz));
    this.moveSearch({ id: `seek:${probe}`, name: "FM search", freqMhz: probe / 1e6 });
  }

  private settleRetune(stream: StreamSessionSnapshot | null): boolean {
    const target = this.pendingStation;
    if (this.retuneStartedAt === null || !target || !this.activeStation || !stream
      || stream.id !== this.streamId || stream.demodMode !== "wfm"
      || stream.phase !== "running" || stream.pendingFreqHz !== null) return false;

    const matches = (station: RadioSessionFmStation) =>
      stream.freqHz === Math.round(station.freqMhz * 1_000_000) && stream.label === streamLabel(station);
    // RETUNE_FAILED clears the native pending fields but keeps the original stream.
    const accepted = matches(target);
    if (!accepted && !matches(this.activeStation)) return false;
    this.retuneStartedAt = null;
    this.lastError = null;
    this.pendingStation = null;
    this.state = "active";
    this.resetEvidence();
    if (accepted) {
      this.site = this.request.site ?? LOCAL_FM_SITE;
      this.activeStation = target;
      this.telemetry = this.spectrum = null;
      if (this.search?.stage === "cancel") {
        this.restoreOrigin();
        return true;
      }
      if (this.search?.stage === "measure") {
        this.search.windowStart = Date.now();
        this.search.frames = [];
      } else {
        if (!this.resumeSearchAudio(target)) return true;
        this.request.station = target;
        if (this.search?.stage === "restore") {
          this.seekMessage = `${this.seekMessage} Returned to ${target.freqMhz} MHz.`;
        } else {
          recordConfirmedStation(stationFromTune({ kind: "fm", station: target }));
        }
        this.search = null;
      }
      this.publishSnapshot(this.buildMessage(target));
    } else {
      this.request.site = this.site;
      this.request.station = this.search?.origin ?? this.activeStation;
      if (this.search && this.search.stage !== "restore") {
        if (this.search.stage !== "cancel") this.seekMessage = "Search stopped: frequency change rejected.";
        this.restoreOrigin();
        return true;
      }
      if (this.search) {
        this.failRestore();
        return true;
      }
      this.publishError(`Could not tune to ${target.freqMhz} MHz. Still listening at ${this.activeStation.freqMhz} MHz.`, true);
    }
    return true;
  }

  private resetEvidence() {
    this.evidence = new FmEvidence();
    this.lastReading = null;
  }

  private recordReception(stream: StreamSessionSnapshot) {
    if (!this.audioAvailable || !this.activeStation || stream.freqHz !== hzOf(this.activeStation) ||
      this.activeStation.id.startsWith("seek:")) return;
    const now = Date.now();
    this.evidence.add(this.spectrum, stream.freqHz, now);
    const reported = hackrfService.getReportedWfmRds(stream.id, this.spectrum, false);
    const sample = this.evidence.sample(stream.freqHz, reported, now);
    if (!sample) return;
    const identity = JSON.stringify([sample.pi, sample.ps, sample.alternativeFrequenciesHz]);
    const previous = this.lastReading;
    if (previous && (sample.at <= previous.at || (sample.at - previous.at < 15000 &&
      (!sample.pi || previous.identity === identity)))) return;
    this.lastReading = { at: sample.at, identity };
    try {
      recordFmObservation(this.site, sample);
    } catch {
      this.scanMessage = "Reception history is unavailable. Audio is unaffected.";
    }
  }

  private saveSurvey(status: FmScan["status"], message: string) {
    const survey = this.survey;
    if (!survey) return;
    this.survey = null;
    this.scanMessage = message;
    this.resetEvidence();
    const { id, startedAt, results, site } = survey;
    try {
      saveFmScan({ id, startedAt, site, endedAt: Date.now(), status, results });
    } catch {
      this.scanMessage = `${message} Results not saved.`;
    }
  }

  private handleSurvey(outcome: ReturnType<FmBandSurvey["tick"]>) {
    if (!outcome) {
      this.publishSnapshot("Scanning the FM band. Audio paused.");
      return;
    }
    this.saveSurvey(outcome.status, outcome.message);
    if (!outcome.restored) this.publishError(this.scanMessage);
    else this.publishSnapshot(this.scanMessage);
  }

  private tick(): void {
    if (this.stopped) {
      return;
    }

    const hardware = hackrfService.getStatus();
    const activeStream = hardware.activeStream;
    if (this.survey) {
      const feed = hackrfService.getSpectrumFeed();
      this.handleSurvey(this.survey.tick(hardware.usbLink?.state === "disconnected" ? null : activeStream,
        feed.owner === "audio" && feed.stream?.demodMode === "wfm" ? feed.frame : null));
      return;
    }
    const ready = activeStream && activeStream.id === this.streamId && activeStream.demodMode === "wfm"
      && activeStream.phase === "running" && activeStream.pendingFreqHz === null;
    // Discard the first report after a retune: it may straddle the command.
    this.telemetry = ready && activeStream.telemetry
      && Date.parse(activeStream.telemetry.updatedAt) - Date.parse(activeStream.phaseSince) >= 300
      ? activeStream.telemetry : null;

    const spectrumFeed = hackrfService.getSpectrumFeed();
    this.spectrum =
      ready && spectrumFeed.owner === "audio" && spectrumFeed.stream?.demodMode === "wfm"
        && spectrumFeed.frame?.centerFreqHz === activeStream.freqHz
        ? spectrumFeed.frame
        : null;

    if (this.retuneStartedAt !== null) {
      if (this.settleRetune(activeStream)) return;
      if (Date.now() - this.retuneStartedAt >= FM_RETUNE_NOTICE_MS) {
        if (this.state !== "error") this.publishError("FM tuning was not confirmed. Select the station again to retry or stop the receiver.");
        return;
      }
      this.publishSnapshot(this.buildMessage(this.pendingStation ?? this.request.station));
      return;
    }

    // A rejected restore leaves the receiver on the cancelled frequency.
    // Ordinary telemetry must not unmute it before a deliberate retry.
    if (this.state === "error") return;
    if (!activeStream || (this.streamId && activeStream.id !== this.streamId)) {
      if (this.search) {
        this.publishError("FM search stopped: the receiver stream is unavailable.");
        return;
      }
      this.publishSnapshot("Waiting for FM stream confirmation.");
      return;
    }

    if (!this.streamId) {
      this.streamId = activeStream.id;
    }

    if (this.search && !ready && Date.now() >= this.search.deadline) {
      this.publishError("FM search stopped: the receiver did not settle.");
      return;
    }
    if (activeStream.phase === "retuning") {
      this.state = "tuning";
    } else if (activeStream.phase === "starting") {
      this.state = "starting";
    } else {
      this.state = "active";
    }

    this.recordStartupOnSamples(activeStream);
    if (ready && hardware.usbLink?.state !== "disconnected") this.recordReception(activeStream);
    if (this.search && this.state === "active") {
      this.measureWindow();
      if (this.pendingStation || !this.search) return;
    }
    const station = this.pendingStation ?? this.activeStation ?? this.request.station;
    this.publishSnapshot(this.buildMessage(station));
  }
}
