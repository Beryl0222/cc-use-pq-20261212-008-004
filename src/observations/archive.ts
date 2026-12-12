import { code, fingerprint, type Evidence, type SignedItem, type Original } from "./schema.js";
import { limits } from "../xml/tokenizer.js";
import type { ParsedLog } from "../xml/ledger-reader.js";

export interface Collection {
  sources: { id: string; bytes: number; rejected: number; issues: ParsedLog["issues"] }[];
  values: Map<string, SignedItem>;
  conflicts: Map<string, SignedItem[]>;
  captures: Map<string, SignedItem<Extract<Evidence, { kind: "capture" }>>[]>;
  audits: Map<string, SignedItem<Extract<Evidence, { kind: "audit" }>>[]>;
  attestations: Map<string, SignedItem<Extract<Evidence, { kind: "lecturer" }>>[]>;
  sky: Map<string, SignedItem<Extract<Evidence, { kind: "weather" }>>[]>;
  registrations: Map<string, SignedItem<Extract<Evidence, { kind: "reservation" }>>[]>;
}

export const compareOrigin = (a: Original, b: Original) => a.origin.localeCompare(b.origin, "en") || a.ordinal - b.ordinal;

export function dedup(items: Original[]) {
  return Array.from(new Map(items.map(row => [row.origin + "/" + row.ordinal, row])).values()).sort(compareOrigin);
}

function append<T>(map: Map<string, T[]>, tag: string, row: T) {
  const items = map.get(tag) ?? [];
  items.push(row);
  map.set(tag, items);
}

export function archive(logs: ParsedLog[]): Collection {
  if (logs.length > 32 || logs.reduce((sum, row) => sum + row.bytes, 0) > limits.collection) {
    throw new RangeError("collection byte budget exceeded");
  }
  if (logs.reduce((sum, row) => sum + row.entries.length, 0) > 25_000) {
    throw new RangeError("collection record limit exceeded");
  }
  const data: Collection = { sources: [], values: new Map(), conflicts: new Map(),
    captures: new Map(), audits: new Map(), attestations: new Map(), sky: new Map(), registrations: new Map() };
  const seen = new Set<string>();
  const grouped = new Map<string, Map<string, SignedItem>>();
  for (const log of logs.toSorted((a, b) => a.source.localeCompare(b.source, "en"))) {
    code(log.source);
    if (seen.has(log.source)) {
      throw new RangeError("same source id used twice");
    }
    seen.add(log.source);
    data.sources.push({ id: log.source, bytes: log.bytes, rejected: log.rejected, issues: log.issues });
    for (const row of log.entries) {
      const tag = code(row.record.id);
      const variants = grouped.get(tag) ?? new Map();
      const sha = fingerprint(row.record);
      const present = variants.get(sha);
      if (present) {
        present.witnesses.push(...row.witnesses);
      } else {
        variants.set(sha, { record: row.record, witnesses: row.witnesses.slice() });
      }
      grouped.set(tag, variants);
    }
  }
  for (const [key, byHash] of grouped) {
    const variants = Array.from(byHash.values()).map(row => ({ ...row, witnesses: dedup(row.witnesses) }));
    if (variants.length !== 1) {
      data.conflicts.set(key, variants);
      continue;
    }
    const row = variants[0];
    data.values.set(key, row);
    const record = row.record;
    if (record.kind === "capture") {
      append(data.captures, record.session, { record, witnesses: row.witnesses });
    } else if (record.kind === "audit") {
      append(data.audits, record.target, { record, witnesses: row.witnesses });
    } else if (record.kind === "lecturer") {
      append(data.attestations, record.educator, { record, witnesses: row.witnesses });
    } else if (record.kind === "weather") {
      append(data.sky, record.telescope, { record, witnesses: row.witnesses });
    } else if (record.kind === "reservation") {
      append(data.registrations, record.session, { record, witnesses: row.witnesses });
    }
  }
  return data;
}

export function sourceStatus(collection: Collection, max: number) {
  if (!Number.isInteger(max) || max < 1 || max > 200) {
    throw new RangeError("invalid diagnostic cap");
  }
  const totalFaults = collection.sources.reduce((sum, source) => sum + source.rejected, 0);
  const available = collection.sources.flatMap(row => row.issues.map(item => ({ ...item, source: row.id })));
  const faults = available.slice(0, max);
  return { sources: collection.sources.map(({ issues, ...row }) => ({ ...row, retained: issues.length })),
    records: collection.values.size, conflicts: collection.conflicts.size, totalFaults, faults,
    omitted: totalFaults - faults.length };
}
