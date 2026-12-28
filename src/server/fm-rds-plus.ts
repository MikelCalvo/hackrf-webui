import { rdsCharacter } from "./fm-rds-text";

// IEC 62106-2 group availability and IEC 62106-6 Annex A (37-bit type A payload).
const ODA_GROUPS = new Set([10, 12, 14, 16, 18, 22, 24, 26]); // 5A–9A, 11A–13A
const RT_PLUS_AID = 0x4bd7;
// The broadcaster repeats identification at least every 10 seconds. Allow a little jitter.
const ODA_MAX_AGE_MS = 12_000;

const ITEM_TITLE = 1;
const ITEM_ARTIST = 4;
type Marker = { type: number; start: number; length: number };
type TimedMarker = Marker & { at: number };

export class RdsRadioTextPlus {
  private assignment: { group: number; at: number } | null = null;
  private generation = 0;
  private item: { toggle: boolean; generation: number } | null = null;
  private blockedGeneration: number | null = null;
  private markers = new Map<number, TimedMarker>();

  expire(generation: number, nowMs: number, maxAgeMs: number): void {
    if (this.assignment && nowMs - this.assignment.at > ODA_MAX_AGE_MS) this.clearAssignment();
    if (this.generation !== generation) {
      this.generation = generation;
      this.markers.clear();
    }
    for (const [type, tag] of this.markers) {
      if (nowMs - tag.at > maxAgeMs) this.markers.delete(type);
    }
  }

  announce(group: number, aid: number, nowMs: number): void {
    if (aid === RT_PLUS_AID && ODA_GROUPS.has(group)) {
      if (this.assignment?.group !== group) this.clearAssignment();
      this.assignment = { group, at: nowMs };
    } else if (aid === RT_PLUS_AID || this.assignment?.group === group) {
      // RT+ is disabled/reassigned, or another application takes over this group.
      this.clearAssignment();
    }
  }

  ingest(group: number, b: number, c: number, d: number, nowMs: number, bytes: readonly number[] | null): void {
    if (this.assignment?.group !== group) return;
    const toggle = (b & 0x10) !== 0;
    const running = (b & 8) !== 0;
    if (this.item && this.item.toggle !== toggle) {
      this.markers.clear();
      if (this.item.generation === this.generation) this.blockedGeneration = this.generation;
    }
    this.item = { toggle, generation: this.generation };
    if (!running) this.markers.clear();
    // Tags have no text identifier. Never apply them before seeing a RadioText generation,
    // or to the unchanged text of an item that has just toggled.
    if (!running || this.generation === 0 || this.blockedGeneration === this.generation) return;

    const first = { type: ((b & 7) << 3) | (c >> 13), start: (c >> 7) & 63, length: ((c >> 1) & 63) + 1 };
    const second = { type: ((c & 1) << 5) | (d >> 11), start: (d >> 5) & 63, length: (d & 31) + 1 };
    if (first.type === second.type && (first.start !== second.start || first.length !== second.length)) {
      this.markers.delete(first.type);
      return;
    }
    for (const tag of [first, second]) {
      // Any ITEM class (1–11) can carry the Annex A clear-by-spaces signal.
      if (tag.type >= 1 && tag.type <= 11) this.markers.set(tag.type, { ...tag, at: nowMs });
    }
    this.clearSpaces(bytes);
  }

  clearSpaces(bytes: readonly number[] | null): void {
    if (bytes === null) return;
    for (const tag of this.markers.values()) {
      const end = tag.start + tag.length;
      if (end <= bytes.length && bytes.slice(tag.start, end).every((byte) => byte === 0x20)) {
        this.markers.clear();
        return;
      }
    }
  }

  resolve(bytes: readonly number[] | null): { title: string | null; artist: string | null } {
    const result: { title: string | null; artist: string | null } = { title: null, artist: null };
    if (bytes === null) return result;
    for (const [type, tag] of this.markers) {
      if (type !== ITEM_TITLE && type !== ITEM_ARTIST) continue;
      if (tag.start + tag.length > bytes.length) continue;
      const field = bytes.slice(tag.start, tag.start + tag.length).map(rdsCharacter);
      if (field.some((char) => char === undefined)) continue;
      const value = field.join("").trim() || null;
      if (type === ITEM_TITLE) result.title = value;
      else result.artist = value;
    }
    return result;
  }

  private clearAssignment(): void {
    this.assignment = null;
    this.markers.clear();
    this.item = null;
    this.blockedGeneration = null;
  }
}
