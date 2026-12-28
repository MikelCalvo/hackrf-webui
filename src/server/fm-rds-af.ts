// IEC 62106-2, group 0A. This decoder only exposes Band II FM alternatives.
const BAND_BASE_HZ = 87_500_000;
const CHANNEL_STEP_HZ = 100_000;
const COUNT_BASE = 224;
const FILLER = 205;
const AM_PREFIX = 250;

function isFmCode(code: number): boolean {
  return code >= 1 && code <= 204;
}

type AfCandidate = {
  count: number;
  anchor: number;
  pairs: number;
  onlyAnchoredPairs: boolean;
  ascendingAlternatives: Set<number>;
  methodA: Set<number> | null;
  amNext: boolean;
  amCount: number;
};

export class RdsAlternativeFrequencies {
  private candidate: AfCandidate | null = null;
  private methodA: Set<number> | null = null;
  private methodB = new Map<number, Set<number>>();
  private continuedAnchor: number | null = null;
  private lastAt: number | null = null;

  ingest(word: number, nowMs: number, maxAgeMs: number): void {
    if (this.lastAt !== null && nowMs - this.lastAt > maxAgeMs) {
      this.candidate = null;
      this.continuedAnchor = null;
    }
    this.lastAt = nowMs;
    const high = word >> 8;
    const low = word & 0xff;
    if (high >= COUNT_BASE && high <= COUNT_BASE + 25) {
      if (this.candidate !== null || low !== this.continuedAnchor) this.continuedAnchor = null;
      this.candidate = null;
      if (high === COUNT_BASE && low === FILLER) {
        this.methodA = null;
        this.methodB.clear();
      } else if (high > COUNT_BASE && (isFmCode(low) || low === AM_PREFIX)) {
        this.candidate = {
          count: high - COUNT_BASE,
          anchor: low,
          pairs: 0,
          onlyAnchoredPairs: isFmCode(low),
          ascendingAlternatives: new Set(),
          methodA: new Set(),
          amNext: false,
          amCount: 0,
        };
        this.consumeMethodA(this.candidate, [low]);
        this.finishCandidate(this.candidate);
      }
      return;
    }

    const candidate = this.candidate;
    if (candidate === null) {
      if (high !== FILLER || low !== FILLER) this.continuedAnchor = null;
      return;
    }
    candidate.pairs++;
    if (candidate.onlyAnchoredPairs) {
      candidate.onlyAnchoredPairs = isFmCode(high) && isFmCode(low) && high !== low &&
        (high === candidate.anchor || low === candidate.anchor);
      if (candidate.onlyAnchoredPairs && high < low) {
        candidate.ascendingAlternatives.add(high === candidate.anchor ? low : high);
      }
    }
    this.consumeMethodA(candidate, [high, low]);
    this.finishCandidate(candidate);
  }

  snapshot(freqHz: number): number[] {
    const tunedCode = (freqHz - BAND_BASE_HZ) / CHANNEL_STEP_HZ;
    const codes = this.methodB.size > 0 ? this.methodB.get(tunedCode) : this.methodA;
    return [...(codes ?? [])]
      .filter((code) => code !== tunedCode)
      .map((code) => BAND_BASE_HZ + code * CHANNEL_STEP_HZ)
      .sort((a, b) => a - b);
  }

  private consumeMethodA(candidate: AfCandidate, codes: number[]): void {
    for (const code of codes) {
      const fm = candidate.methodA;
      if (fm === null) return;
      const count = fm.size + candidate.amCount;
      if (candidate.amNext && code >= 1 && code <= 135) {
        candidate.amCount++;
        candidate.amNext = false;
      } else if (!candidate.amNext && count < candidate.count && code === AM_PREFIX) {
        candidate.amNext = true;
      } else if (!candidate.amNext && count < candidate.count && isFmCode(code) && !fm.has(code)) {
        fm.add(code);
      } else if (!(count === candidate.count && code === FILLER)) {
        candidate.methodA = null;
      }
    }
  }

  private finishCandidate(candidate: AfCandidate): void {
    // Method B counts the anchor plus both code positions in every following pair.
    // Repeated anchor + complete framing distinguish B from a distinct Method A list.
    if (candidate.pairs > 0 && candidate.onlyAnchoredPairs && candidate.pairs * 2 + 1 === candidate.count) {
      this.methodA = null;
      if (candidate.anchor === this.continuedAnchor) {
        for (const code of this.methodB.get(candidate.anchor) ?? []) candidate.ascendingAlternatives.add(code);
      }
      this.methodB.set(candidate.anchor, candidate.ascendingAlternatives);
      // A transmitter with more than 12 alternatives continues in another sublist.
      this.continuedAnchor = candidate.pairs === 12 ? candidate.anchor : null;
      this.candidate = null;
    } else if (candidate.methodA && candidate.methodA.size + candidate.amCount === candidate.count) {
      if (this.methodB.size === 0) this.methodA = candidate.methodA;
      this.continuedAnchor = null;
      this.candidate = null;
    } else if (candidate.methodA === null && (!candidate.onlyAnchoredPairs || candidate.count % 2 === 0)) {
      this.continuedAnchor = null;
      this.candidate = null;
    }
  }
}
