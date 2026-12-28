import type { FmRds } from "@/lib/fm-rds";
import { RdsAlternativeFrequencies } from "./fm-rds-af";
import { RdsRadioTextPlus } from "./fm-rds-plus";
import { rdsCharacter, RdsRadioText } from "./fm-rds-text";

const MAX_AGE_MS = 6_000;

// IEC 62106-4 Programme Type codes (RDS, not North American RBDS).
const PTY_LABELS = [
  "None", "News", "Current Affairs", "Information", "Sport", "Education", "Drama", "Culture",
  "Science", "Varied", "Pop Music", "Rock Music", "Easy Listening", "Light Classical",
  "Serious Classical", "Other Music", "Weather", "Finance", "Children's Programmes", "Social Affairs",
  "Religion", "Phone-in", "Travel", "Leisure", "Jazz Music", "Country Music", "National Music",
  "Oldies Music", "Folk Music", "Documentary", "Alarm Test", "Alarm",
];

function isWord(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xffff;
}

export class FmRdsDecoder {
  private pi = 0;
  private confirmed = false;
  private pty = 0;
  private lastGroupAt: number | null = null;
  private psRound = new Map<number, number>();
  private psPreviousRound: number[] | null = null;
  private psName: string | null = null;
  private af = new RdsAlternativeFrequencies();
  private text = new RdsRadioText();
  private rtPlus = new RdsRadioTextPlus();

  reset(): void {
    this.pi = 0;
    this.confirmed = false;
    this.pty = 0;
    this.lastGroupAt = null;
    this.psRound.clear();
    this.psPreviousRound = null;
    this.psName = null;
    this.af = new RdsAlternativeFrequencies();
    this.text = new RdsRadioText();
    this.rtPlus = new RdsRadioTextPlus();
  }

  // Acceptance belongs to this group; a snapshot can still hold an older PI.
  ingest(blocks: readonly number[], nowMs: number): boolean {
    if (blocks.length !== 4 || !Number.isFinite(nowMs) || Math.abs(nowMs) > 8.64e15) return false;
    const [pi, b, c, d] = blocks;
    if (!isWord(pi) || !isWord(b) || !isWord(c) || !isWord(d)) return false;
    // Country identifier 0 is not assigned. In version B, C' repeats block A.
    if (pi < 0x1000 || ((b & 0x800) !== 0 && c !== pi)) return false;
    if (this.lastGroupAt !== null && nowMs < this.lastGroupAt) return false;
    this.expireStation(nowMs);
    if (pi !== this.pi) this.reset();
    else this.confirmed = true;
    this.pi = pi;
    this.pty = (b >> 5) & 31;
    this.lastGroupAt = nowMs;
    this.text.expire(nowMs, MAX_AGE_MS);
    const group = b >> 11;
    if (group === 0 || group === 1) this.ingestPs(b & 3, d);
    if (group === 0) this.af.ingest(c, nowMs, MAX_AGE_MS);
    if (group === 4 || group === 5) this.text.ingest(b, c, d, nowMs);
    this.rtPlus.expire(this.text.generation, nowMs, MAX_AGE_MS);
    if (group === 4 || group === 5) this.rtPlus.clearSpaces(this.text.bytes);
    if (group === 6) this.rtPlus.announce(b & 31, d, nowMs);
    else this.rtPlus.ingest(group, b, c, d, nowMs, this.text.bytes);
    return true;
  }

  // The caller resets at stream/frequency changes; freqHz also selects a Method B AF list.
  snapshot(freqHz: number, nowMs: number): FmRds | null {
    if (!Number.isFinite(nowMs) || this.lastGroupAt === null || nowMs < this.lastGroupAt) return null;
    this.expireStation(nowMs);
    if (!this.confirmed || this.lastGroupAt === null) return null;
    this.text.expire(nowMs, MAX_AGE_MS);
    this.rtPlus.expire(this.text.generation, nowMs, MAX_AGE_MS);
    const radioText = this.text.bytes?.map((byte) => rdsCharacter(byte) ?? " ").join("").trim() || null;
    return {
      freqHz,
      updatedAt: new Date(this.lastGroupAt).toISOString(),
      pi: this.pi.toString(16).toUpperCase(),
      ps: this.psName,
      radioText,
      pty: this.pty,
      ptyLabel: PTY_LABELS[this.pty],
      alternativeFrequenciesHz: this.af.snapshot(freqHz),
      ...this.rtPlus.resolve(this.text.bytes),
    };
  }

  private ingestPs(address: number, word: number): void {
    if ((this.psPreviousRound && this.psPreviousRound[address] !== word) ||
        (this.psRound.has(address) && this.psRound.get(address) !== word)) {
      this.psName = null;
      this.psPreviousRound = null;
      this.psRound.clear();
    }
    this.psRound.set(address, word);
    if (this.psRound.size !== 4) return;

    const round = [0, 1, 2, 3].map((i) => this.psRound.get(i)!);
    if (this.psPreviousRound) {
      const name = round.flatMap((pair) => [pair >> 8, pair & 0xff])
        .map((byte) => rdsCharacter(byte) ?? " ").join("");
      this.psName = name.trim() ? name : null;
    }
    this.psPreviousRound = round;
    this.psRound.clear();
  }

  private expireStation(nowMs: number): void {
    if (this.lastGroupAt !== null && nowMs - this.lastGroupAt > MAX_AGE_MS) this.reset();
  }
}
