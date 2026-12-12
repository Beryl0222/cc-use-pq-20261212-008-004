import { dedup, type Collection } from "../observations/archive.js";
import type { Capture, Original, Session, SignedItem, Weather } from "../observations/schema.js";

interface Window {
  from: number;
  to: number;
  clarity: number | null;
  state: "clear" | "opaque" | "unobserved" | "contested";
  evidence: Original[];
}

export function skyWindow(collection: Collection, telescope: string, from: number, to: number, threshold: number) {
  if (!(Number.isInteger(from) && Number.isInteger(to) && from >= 0 && from < to && to <= 1_000_000)) {
    throw new RangeError("weather query outside teaching time");
  }
  const accepted = collection.sky.get(telescope)?.filter(row => row.record.from < to && row.record.to > from) ?? [];
  const disputed: SignedItem<Weather>[] = [];
  for (const variants of collection.conflicts.values()) {
    for (const row of variants) {
      if (row.record.kind === "weather" && row.record.telescope === telescope && row.record.from < to && row.record.to > from) {
        disputed.push({ record: row.record, witnesses: row.witnesses });
      }
    }
  }
  const bounds = new Set([from, to]);
  for (const item of [...accepted, ...disputed]) {
    bounds.add(Math.max(from, item.record.from));
    bounds.add(Math.min(to, item.record.to));
  }
  if (bounds.size > 512) {
    throw new RangeError("too many independent weather ranges");
  }
  const offsets = Array.from(bounds).sort((a, b) => a - b);
  const split: Window[] = [];
  for (let i = 1; i < offsets.length; i++) {
    const from = offsets[i - 1];
    const to = offsets[i];
    const covered = (r: SignedItem<Weather>) => r.record.from <= from && r.record.to >= to;
    const usable = accepted.filter(covered);
    const competing = disputed.filter(covered);
    const readings = new Set(usable.map(row => row.record.clarity));
    const clarity = readings.size === 1 && competing.length === 0 ? usable[0].record.clarity : null;
    const state = competing.length || readings.size > 1 ? "contested"
      : clarity === null ? "unobserved" : clarity >= threshold ? "clear" : "opaque";
    const evidence = dedup([...usable, ...competing].flatMap(row => row.witnesses));
    const current = split.at(-1);
    if (current && current.state === state && current.clarity === clarity && JSON.stringify(current.evidence) === JSON.stringify(evidence)) {
      current.to = to;
    } else {
      split.push({ from, to, clarity, state, evidence });
    }
  }
  return { suitable: split.every(row => row.state === "clear"), ranges: split,
    references: dedup(split.flatMap(row => row.evidence)) };
}

export function captureSky(collection: Collection, session: Session, capture: Capture) {
  if (capture.from < session.starts || capture.to > session.until) {
    return { suitable: false, reason: "outside reserved window", ranges: [], references: [] };
  }
  const result = skyWindow(collection, session.telescope, capture.from, capture.to, 70);
  return { ...result, reason: result.suitable ? null : "weather does not verify the entire capture" };
}
