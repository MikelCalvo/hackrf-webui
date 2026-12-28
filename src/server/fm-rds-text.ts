// Basic RDS repertoire and its UCS-2 equivalents, IEC 62106-4 Tables 4–5.
const HIGH_CHARS = [
  "áàéèíìóòúùÑÇŞß¡Ĳ",
  "âäêëîïôöûüñçşğıĳ",
  "ªα©‰Ğěňőπ€£$←↑→↓",
  "º¹²³±İńűµ¿÷°¼½¾§",
  "ÁÀÉÈÍÌÓÒÚÙŘČŠŽÐĿ",
  "ÂÄÊËÎÏÔÖÛÜřčšžđŀ",
  "ÃÅÆŒŷÝÕØÞŊŔĆŚŹŦð",
  "ãåæœŵýõøþŋŕćśźŧ",
].join("");

export function rdsCharacter(byte: number): string | undefined {
  switch (byte) {
    case 0x24: return "¤";
    case 0x5e: return "―";
    case 0x60: return "‖";
    case 0x7e: return "‾";
  }
  if (byte >= 0x80) return HIGH_CHARS[byte - 0x80];
  if (byte >= 0x20 && byte < 0x7f) return String.fromCharCode(byte);
}

export class RdsRadioText {
  generation = 0;
  bytes: number[] | null = null;

  private variant: number | null = null;
  private known = new Map<number, number[]>();
  private cycle = new Map<number, number[]>();
  private cycleStartedAt: number | null = null;
  private lastCompleteAt: number | null = null;

  expire(nowMs: number, maxAgeMs: number): void {
    if (this.cycleStartedAt !== null && nowMs - this.cycleStartedAt > maxAgeMs) {
      this.cycle.clear();
      this.cycleStartedAt = null;
      if (this.bytes === null) this.clear();
    }
    if (this.lastCompleteAt !== null && nowMs - this.lastCompleteAt > maxAgeMs) {
      // A fresh incomplete repeat can still finish, but not with pre-expiry segments or tags.
      this.generation++;
      this.bytes = null;
      this.lastCompleteAt = null;
      this.known = new Map(this.cycle);
    }
  }

  ingest(b: number, c: number, d: number, nowMs: number): void {
    const variant = b & 0x810; // group version (width) and text A/B
    const width = (variant & 0x800) !== 0 ? 2 : 4;
    const address = b & 15;
    const segment = width === 2 ? [d >> 8, d & 0xff] : [c >> 8, c & 0xff, d >> 8, d & 0xff];
    const end = segment.indexOf(0x0d);
    if (end !== -1) segment.length = end + 1;

    if (this.variant !== variant) this.clear();
    this.variant = variant;
    if (this.bytes !== null && address > Math.floor(this.bytes.length / width)) return;
    const previous = this.known.get(address);
    // Also guard against encoders that change text without toggling A/B.
    if (previous && (previous.length !== segment.length || previous.some((byte, i) => byte !== segment[i]))) {
      this.clear();
    }
    this.known.set(address, segment);
    this.cycle.set(address, segment);
    this.cycleStartedAt ??= nowMs;

    const bytes: number[] = [];
    for (let i = 0; i < 16; i++) {
      const part = this.cycle.get(i);
      if (!part) return;
      bytes.push(...part);
      if (part.at(-1) === 0x0d) {
        bytes.pop();
        break;
      }
    }
    this.bytes = bytes;
    this.lastCompleteAt = nowMs;
    this.cycle.clear();
    this.cycleStartedAt = null;
  }

  private clear(): void {
    this.generation++;
    this.bytes = null;
    this.lastCompleteAt = null;
    this.known.clear();
    this.cycle.clear();
    this.cycleStartedAt = null;
  }
}
