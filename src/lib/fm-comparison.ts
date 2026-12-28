import type { FmObservation, FmScan } from "@/lib/fm-survey";

export type FmComparisonRow = {
  freqHz: number;
  presence: "added" | "missing" | "both";
  before: FmObservation | null;
  after: FmObservation | null;
  piChanged: boolean;
  snrDeltaDb: number | null;
};

// Compare observations at exact received frequencies, not catalog labels or PS names.
export function compareFmScans(before: FmScan, after: FmScan): FmComparisonRow[] | null {
  if (before.status !== "complete" || after.status !== "complete" ||
    before.id === after.id || before.site.key !== after.site.key) return null;

  const baseline = new Map(before.results.map((sample) => [sample.freqHz, sample]));
  const compared = new Map(after.results.map((sample) => [sample.freqHz, sample]));
  return [...new Set([...baseline.keys(), ...compared.keys()])].sort((a, b) => a - b).map((freqHz) => {
    const old = baseline.get(freqHz) ?? null;
    const next = compared.get(freqHz) ?? null;
    return {
      freqHz,
      presence: !old ? "added" : !next ? "missing" : "both",
      before: old,
      after: next,
      piChanged: old?.pi != null && next?.pi != null && old.pi !== next.pi,
      snrDeltaDb: old?.snrDb != null && next?.snrDb != null ? next.snrDb - old.snrDb : null,
    };
  });
}
