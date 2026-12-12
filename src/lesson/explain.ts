import { type Collection, dedup } from "../observations/archive.js";
import { code, count, type Lecturer, type Original, type SignedItem, type Session } from "../observations/schema.js";
import { assess } from "./review.js";

interface AuthorityRange {
  from: number;
  to: number;
  status: "qualified" | "absent" | "ambiguous";
  eligible: string[];
  contested: string[];
  evidence: Original[];
}

export function instructorWindows(input: Collection, cls: string, educator: string, role: Lecturer["scope"],
  start: number, end: number, limit: number) {
  code(cls);
  code(educator);
  count(start, 0, 1_000_000, "instructor period");
  count(end, start + 1, 1_000_000, "instructor period");
  count(limit, 1, 200, "instructor report limit");
  if (role !== "capture" && role !== "session") {
    throw new RangeError("invalid teaching role");
  }
  const relevant = (row: Lecturer) => row.educator === educator && row.classId === cls && row.scope === role
    && row.from < end && row.to > start;
  const trusted = (input.attestations.get(educator) ?? []).filter(row => relevant(row.record));
  const rivals: SignedItem<Lecturer>[] = [];
  for (const group of input.conflicts.values()) {
    for (const row of group) {
      if (row.record.kind === "lecturer" && relevant(row.record)) {
        rivals.push({ record: row.record, witnesses: row.witnesses });
      }
    }
  }

  const endpoints = new Set([start, end]);
  for (const { record } of [...trusted, ...rivals]) {
    endpoints.add(Math.max(start, record.from));
    endpoints.add(Math.min(end, record.to));
  }
  if (endpoints.size > 512) {
    throw new RangeError("too many instructor boundaries");
  }
  const ordered = Array.from(endpoints).sort((a, b) => a - b);
  const totals = { "qualified": 0, "absent": 0, "ambiguous": 0 };
  const windows: AuthorityRange[] = [];
  for (let i = 1; i < ordered.length; i++) {
    const from = ordered[i - 1];
    const to = ordered[i];
    const applies = (row: SignedItem<Lecturer>) => row.record.from <= from && row.record.to >= to;
    const active = trusted.filter(applies);
    const competing = rivals.filter(applies);
    const status = competing.length || active.length > 1 ? "ambiguous" : active.length === 1 ? "qualified" : "absent";
    totals[status] += to - from;
    if (windows.length < limit) {
      windows.push({ from, to, status, eligible: active.map(row => row.record.id).sort(),
        contested: Array.from(new Set(competing.map(row => row.record.id))).sort(),
        evidence: dedup([...active, ...competing].flatMap(row => row.witnesses)) });
    }
  }
  return { classId: cls, educator, role, from: start, to: end, totals, windows, omitted: ordered.length - 1 - windows.length };
}

export function sourceDependencies(input: Collection, session: string, at: number, max: number) {
  count(max, 1, 200, "source report limit");
  const check = assess(input, session, at);
  if (check.status === "unknown") {
    return { ok: false as const, session, conflicting: check.conflicts };
  }
  const uses = new Map<string, { from: number; to: number; cited: Set<number>; captured: Set<string>; rejected: number }>();
  function add(row: Original, context: string | null) {
    const data = uses.get(row.origin) ?? { from: row.from, to: row.to, cited: new Set(), captured: new Set(), rejected: 0 };
    data.from = Math.min(data.from, row.from);
    data.to = Math.max(data.to, row.to);
    data.cited.add(row.ordinal);
    if (context) {
      data.captured.add(context);
    }
    uses.set(row.origin, data);
  }
  for (const reference of check.evidence) {
    add(reference, null);
  }
  for (const capture of check.records) {
    for (const ref of capture.witnesses) {
      add(ref, capture.id);
    }
  }
  for (const item of input.sources) {
    const found = uses.get(item.id);
    if (found) {
      found.rejected = item.rejected;
    }
  }
  const rows = Array.from(uses).sort(([a], [b]) => a.localeCompare(b, "en")).map(([id, context]) => ({
    id, from: context.from, to: context.to, cited: Array.from(context.cited).sort((a, b) => a - b),
    captures: Array.from(context.captured).sort(), sourceDiagnostics: context.rejected,
  }));
  return { ok: true as const, session, state: check.status, summary: rows.slice(0, max), total: rows.length,
    hidden: Math.max(0, rows.length - max) };
}

export function learnerHistory(input: Collection, cls: string, learner: string, at: number, limit: number) {
  code(cls);
  code(learner);
  count(at, 0, 1_000_000, "learner review time");
  count(limit, 1, 200, "learner result limit");
  const rows = [];
  let confirmed = 0;
  let pending = 0;
  const possible = [...input.registrations.entries()].filter(([, values]) =>
    values.some(row => row.record.learner === learner && row.record.classId === cls && row.record.created <= at));
  const sequence = possible.map(([id]) => [id, input.values.get(id)] as const).filter(([, session]) => session?.record.kind === "session")
    .sort(([a, x], [b, y]) => {
      const first = x!.record as Session;
      const second = y!.record as Session;
      return first.starts - second.starts || a.localeCompare(b, "en");
    });
  for (const [id, named] of sequence) {
    if (named?.record.kind !== "session" || named.record.classId !== cls) {
      continue;
    }
    const outcome = assess(input, id, at);
    if (outcome.status === "unknown") {
      continue;
    }
    const accepted = outcome.enrolled.accepted.find(row => row.learner === learner);
    const waitList = outcome.enrolled.waiting.filter(row => row.learner === learner);
    if (accepted) {
      confirmed++;
    } else {
      pending++;
    }
    if (rows.length < limit) {
      rows.push({ session: id, slot: [named.record.starts, named.record.until], decision: outcome.status,
        enrolled: accepted?.seats ?? 0, reasons: waitList.map(row => row.reason) });
    }
  }
  return { classId: cls, learner, at, total: confirmed + pending, confirmed, pending,
    omitted: confirmed + pending - rows.length, rows };
}
