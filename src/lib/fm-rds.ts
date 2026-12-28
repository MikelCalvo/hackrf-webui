// Only data decoded from the current FM multiplex. No catalogue fallbacks.
export type FmRds = {
  freqHz: number;
  updatedAt: string;
  pi: string;
  ps: string | null;
  radioText: string | null;
  pty: number;
  ptyLabel: string;
  alternativeFrequenciesHz: number[];
  artist: string | null;
  title: string | null;
};
