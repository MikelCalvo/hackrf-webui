import { randomUUID } from "node:crypto";
import { FM_HISTORY_MIN_SNR_DB, type FmObservation, type FmScan, type FmScanProgress, type FmSite } from "@/lib/fm-survey";
import { estimateFmQuality, FM_SCAN_CENTERS, fmCandidates, hasCenteredFmSignal } from "@/lib/reception-quality";
import type { SpectrumFrame, StreamSessionSnapshot } from "@/lib/types";
import { hackrfService } from "@/server/hackrf";

// A decoded PI identifies a programme, not its carrier. The native RDS
// frequency is a dial label, so both survey and listening need RF evidence.
const CENTER_TOLERANCE_HZ = 25_000;
export class FmEvidence {
  frames: SpectrumFrame[] = [];
  constructor(private since = Date.now()) {}

  add(frame: SpectrumFrame | null, freqHz: number, now: number) {
    if (!frame || frame.centerFreqHz !== freqHz || frame.updatedAt === this.frames.at(-1)?.updatedAt
      || Date.parse(frame.updatedAt) < this.since + 300 || !estimateFmQuality(frame, null, freqHz, now)) return;
    this.frames = [...this.frames.slice(-2), frame];
  }

  sample(freqHz: number, rds: ReturnType<typeof hackrfService.getReportedWfmRds>, now: number): FmObservation | null {
    const recent = this.frames.slice(-2);
    if (recent.length < 2 || !hasCenteredFmSignal(recent, freqHz, now)) return null;
    // A modulated neighbour can look centered in a short FFT snapshot.
    // Veto it using the average frequency over each full report interval.
    if (recent.some((f) => f.wfmOffsetHz !== undefined && Math.abs(f.wfmOffsetHz) >= CENTER_TOLERANCE_HZ)) return null;
    const levels = this.frames.map((f) => estimateFmQuality(f, null, freqHz, now)?.snrDb)
      .filter((level): level is number => level != null).sort((a, b) => a - b);
    if (levels.length < 2 || levels[Math.floor(levels.length / 2)] < FM_HISTORY_MIN_SNR_DB) return null;
    const snrDb = Math.round(levels[Math.floor(levels.length / 2)] * 10) / 10;
    // The live decoder retains groups longer than our measurement window.
    // Legacy frames can describe a signal, but cannot tie a PI to it.
    const decoded = rds && rds.freqHz === freqHz && Date.parse(rds.updatedAt) >= Date.parse(recent[0].updatedAt)
      && recent.every((f) => Number.isFinite(f.wfmOffsetHz)) ? rds : null;
    return { freqHz, at: Date.parse(decoded?.updatedAt ?? recent[1].updatedAt), snrDb,
      pi: decoded?.pi ?? null, ps: decoded?.ps ?? null,
      alternativeFrequenciesHz: decoded?.alternativeFrequenciesHz ?? [] };
  }
}

const MAX_ACK_MS = 5000;
const MAX_SCAN_MS = 12 * 60_000;
type Outcome = { status: FmScan["status"]; restored: boolean; message: string };

/** Owns exactly one outstanding command on the session's existing WFM stream.
 * Probes never become stations or recents. Even a cancel drains the last ACK
 * before restoring, and an ambiguous ACK never reopens the audio gate. */
export class FmBandSurvey {
  readonly id = randomUUID();
  readonly startedAt = Date.now();
  readonly results: FmObservation[] = [];
  private targets = FM_SCAN_CENTERS;
  private candidates = new Set<number>();
  private stage: FmScanProgress["stage"] = "sweep";
  private index = 0;
  private label = "";
  private pendingAt: number | null = null;
  private measuringAt = 0;
  private evidence = new FmEvidence();
  private status: FmScan["status"] = "complete";
  private reason = "";

  constructor(readonly site: FmSite, private streamId: string, private originHz: number, private originLabel: string) {}

  get progress(): FmScanProgress {
    return { id: this.id, stage: this.stage, index: this.index + 1, total: this.targets.length,
      freqHz: this.targets[this.index], originHz: this.originHz, found: this.results.length,
      cancelling: this.status === "cancelled" };
  }

  cancel() {
    if (this.stage !== "restore" && this.status !== "failed") this.status = "cancelled";
  }

  private fail(message: string): Outcome {
    return { status: "failed", restored: false, message: `${message} Select a station to retry or stop the receiver.` };
  }

  private restore(reason?: string): Outcome | null {
    if (reason) { this.status = "failed"; this.reason = reason; }
    this.stage = "restore";
    this.targets = [this.originHz];
    this.index = 0;
    return this.move();
  }

  move(): Outcome | null {
    this.label = this.stage === "restore" ? this.originLabel : `FM ${this.stage} ${this.id.slice(0, 8)}`;
    const ok = hackrfService.retune(this.targets[this.index], this.label, "wfm", null, this.streamId,
      this.stage === "verify" ? "survey" : "seek");
    if (!ok) return this.fail("FM scan command failed.");
    this.pendingAt = Date.now();
    return null;
  }

  tick(stream: StreamSessionSnapshot | null, frame: SpectrumFrame | null): Outcome | null {
    const now = Date.now();
    const hz = this.targets[this.index];
    if (!stream || stream.id !== this.streamId || stream.demodMode !== "wfm") return this.fail("FM scan lost the receiver.");
    if (this.pendingAt !== null) {
      if (stream.phase !== "running" || stream.pendingFreqHz !== null) {
        return now - this.pendingAt >= MAX_ACK_MS ? this.fail("FM scan tune was not confirmed.") : null;
      }
      this.pendingAt = null;
      if (stream.freqHz !== hz || stream.label !== this.label) {
        if (this.stage === "restore") return this.fail("Could not restore the original frequency.");
        return this.restore("FM scan frequency change rejected.");
      }
      if (this.stage === "restore") {
        if (!hackrfService.resumeWfmAudio(this.streamId, hz)) return this.fail("Could not resume FM audio.");
        const summary = this.reason || `FM scan ${this.status}: ${this.results.length} signals.`;
        return { status: this.status, restored: true, message: `${summary} Returned to ${hz / 1e6} MHz.` };
      }
      this.measuringAt = Date.parse(stream.phaseSince);
      this.evidence = new FmEvidence(this.measuringAt);
    }
    if (stream.phase !== "running" || stream.pendingFreqHz !== null || stream.freqHz !== hz || stream.label !== this.label) {
      return this.fail("FM scan lost its tuning.");
    }
    if (this.status === "cancelled") return this.restore();
    if (now - this.startedAt >= MAX_SCAN_MS) return this.restore("FM scan reached its time limit.");
    const elapsed = now - this.measuringAt;
    this.evidence.add(frame, hz, now);
    const { frames } = this.evidence;
    if (frames.length < 3 && elapsed < 2100) return null;
    if (frames.filter((f) => now - Date.parse(f.updatedAt) <= 1500).length < 2) {
      return this.restore("FM scan stopped: no fresh spectrum.");
    }
    if (this.stage === "sweep") {
      for (const candidate of fmCandidates(frames, hz, now)) this.candidates.add(candidate);
    } else {
      const decoded = hackrfService.getReportedWfmRds(this.streamId, frame, true);
      const sample = this.evidence.sample(hz, decoded, now);
      // Give a weak multiplex more than one PS cycle. A frequency with
      // no traffic still has a finite dwell and never gets a guessed PI.
      if (!sample?.ps && elapsed < (sample?.pi ? 4500 : 2400)) return null;
      if (sample) this.results.push(sample);
    }
    if (++this.index >= this.targets.length) {
      if (this.stage === "verify" || !this.candidates.size) return this.restore();
      this.stage = "verify";
      this.targets = [...this.candidates].sort((a, b) => a - b);
      this.index = 0;
    }
    return this.move();
  }
}
