import type { Collection } from "./archive.js";
import { code, count, fingerprint } from "./schema.js";

export function provenanceDiff(left: Collection, right: Collection, limit: number) {
  count(limit, 1, 200, "source change limit");
  const names = new Set([...left.values.keys(), ...right.values.keys(), ...left.conflicts.keys(), ...right.conflicts.keys()]);
  const changes = [];
  const totals = { added: 0, lost: 0, replaced: 0, disputed: 0, recovered: 0, moved: 0 };
  for (const id of Array.from(names).sort()) {
    const was = left.values.get(id);
    const now = right.values.get(id);
    const oldRivals = left.conflicts.get(id) ?? [];
    const nextRivals = right.conflicts.get(id) ?? [];
    if (JSON.stringify(was) === JSON.stringify(now) && JSON.stringify(oldRivals) === JSON.stringify(nextRivals)) {
      continue;
    }
    const state = nextRivals.length ? "disputed" : oldRivals.length ? "recovered"
      : !was ? "added" : !now ? "lost" : fingerprint(was.record) === fingerprint(now.record) ? "moved" : "replaced";
    totals[state]++;
    if (changes.length < limit) {
      changes.push({ id, state, old: was?.witnesses ?? [], current: now?.witnesses ?? [],
        oldRivals: oldRivals.length, newRivals: nextRivals.length });
    }
  }
  const total = Object.values(totals).reduce((sum, n) => sum + n, 0);
  return { total, omitted: total - changes.length, totals, changes };
}

export function locateOrigin(collection: Collection, source: string, ordinal: number) {
  code(source);
  count(ordinal, 1, 8192, "evidence ordinal");
  for (const row of collection.values.values()) {
    const found = row.witnesses.find(x => x.origin === source && x.ordinal === ordinal);
    if (found) {
      return { status: "verified-record", record: row.record, evidence: found };
    }
  }
  for (const rows of collection.conflicts.values()) {
    for (const row of rows) {
      const found = row.witnesses.find(x => x.origin === source && x.ordinal === ordinal);
      if (found) {
        return { status: "disputed-record", record: row.record, evidence: found };
      }
    }
  }
  const data = collection.sources.find(row => row.id === source);
  return { status: data ? "record-not-indexed" : "unknown-source",
    diagnostics: data?.issues.slice(0, 20) ?? [] };
}
