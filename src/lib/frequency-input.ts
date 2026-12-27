/** A frequency is one decimal value, never a valid prefix of an invalid input. */
export function parseFrequencyMhz(value: string): number {
  const text = value.trim();
  if (!/^\d+(?:[.,]\d{1,6})?$/.test(text)) return Number.NaN;
  return Number(text.replace(",", "."));
}
