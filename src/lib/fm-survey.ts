// Local FM evidence. A survey result is a measurement, not a catalog station.
export type FmSite = { key: string; label: string };
/** Median estimated SNR a centered signal needs before it is saved. */
export const FM_HISTORY_MIN_SNR_DB = 8;
export type FmObservation = {
  freqHz: number;
  at: number; // Unix milliseconds
  snrDb: number | null;
  pi: string | null;
  ps: string | null;
  alternativeFrequenciesHz: number[];
};
export type FmIdentity = {
  pi: string;
  names: string[];
  alternativeFrequenciesHz: number[];
  firstAt: number;
  lastAt: number;
};
export type FmReceptionRecord = {
  freqHz: number;
  firstAt: number;
  lastAt: number;
  bestSnrDb: number | null;
  identities: FmIdentity[]; // newest first, never conflate PI variants
};
export type FmScan = {
  id: string;
  site: FmSite;
  startedAt: number;
  endedAt: number;
  status: "complete" | "cancelled" | "failed";
  results: FmObservation[];
};
export type FmHistory = {
  stations: FmReceptionRecord[];
  scans: FmScan[]; // newest first, for the requested site only
  simulated: boolean;
};
export type FmScanProgress = {
  id: string;
  stage: "sweep" | "verify" | "restore";
  index: number; // one based in this stage
  total: number;
  freqHz: number;
  originHz: number;
  found: number;
  cancelling: boolean;
};
