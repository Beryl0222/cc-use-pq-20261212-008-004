import { dedup, type Collection } from "../observations/archive.js";
import { code, count, type Session, type SignedItem } from "../observations/schema.js";
import { assess } from "./review.js";
import { skyWindow } from "./weather.js";

function sessions(data: Collection, cls?: string) {
  const results: SignedItem<Session>[] = [];
  for (const item of data.values.values()) {
    if (item.record.kind === "session" && (!cls || item.record.classId === cls)) {
      results.push({ record: item.record, witnesses: item.witnesses });
    }
  }
  return results.sort((a, b) => a.record.starts - b.record.starts || a.record.id.localeCompare(b.record.id, "en"));
}

export function classReport(data: Collection, cls: string, at: number, cap: number) {
  code(cls);
  count(at, 0, 1_000_000, "review time");
  count(cap, 1, 200, "report cap");
  const rows = [];
  const totals = { planned: 0, ready: 0, pending: 0, conflicts: 0 };
  for (const { record } of sessions(data, cls)) {
    if (record.starts > at) {
      totals.planned++;
      continue;
    }
    const report = assess(data, record.id, at);
    if (report.status === "ready") {
      totals.ready++;
    } else {
      totals.pending++;
    }
    if (rows.length < cap && report.status !== "unknown") {
      rows.push({ id: record.id, state: report.status, observations: report.records.length,
        participants: report.enrolled.enrolled, rationale: report.problems });
    }
  }
  totals.conflicts = Array.from(data.conflicts.values()).filter(rows =>
    rows.some(row => row.record.kind === "session" && row.record.classId === cls)).length;
  return { classId: cls, at, totals, omitted: totals.ready + totals.pending - rows.length, rows };
}

export function instrumentReport(data: Collection, instrument: string, start: number, end: number, cap: number) {
  code(instrument);
  count(start, 0, 1_000_000, "visible start");
  count(end, start + 1, 1_000_000, "visible end");
  count(cap, 1, 200, "report cap");
  const period = sessions(data).filter(row => row.record.telescope === instrument
    && row.record.starts < end && row.record.until > start);
  const coverage = skyWindow(data, instrument, start, end, 70);
  const overlapping = [];
  const totals = { overlapMinutes: 0, overlaps: 0 };
  let active: typeof period = [];
  for (const item of period) {
    const at = Math.max(start, item.record.starts);
    active = active.filter(row => row.record.until > at);
    for (const partner of active) {
      const to = Math.min(item.record.until, partner.record.until, end);
      if (at >= to) {
        continue;
      }
      totals.overlaps++;
      totals.overlapMinutes += to - at;
      if (overlapping.length < cap) {
        overlapping.push({ from: at, to, sessionA: partner.record.id, sessionB: item.record.id,
          evidence: dedup([...item.witnesses, ...partner.witnesses]) });
      }
    }
    active.push(item);
  }
  return { instrument, start, end, sessionCount: period.length, coverage: coverage.ranges.slice(0, cap),
    overlapCount: totals.overlaps, overlapMinutes: totals.overlapMinutes, overlapping,
    reduced: Math.max(0, totals.overlaps - overlapping.length), hiddenWeather: Math.max(0, coverage.ranges.length - cap) };
}

export function differences(original: Collection, changed: Collection, session: string, at: number, limit: number) {
  count(limit, 1, 200, "change limit");
  const a = assess(original, session, at);
  const b = assess(changed, session, at);
  const before = new Map(a.status === "unknown" ? [] : a.records.map(row => [row.id, row]));
  const later = new Map(b.status === "unknown" ? [] : b.records.map(row => [row.id, row]));
  const ids = Array.from(new Set([...before.keys(), ...later.keys()])).sort();
  const rows = [];
  let total = 0;
  for (const id of ids) {
    const x = before.get(id);
    const y = later.get(id);
    if (JSON.stringify(x) !== JSON.stringify(y)) {
      total++;
      if (rows.length < limit) {
        rows.push({ id, before: x?.state ?? null, after: y?.state ?? null,
          oldReasons: x?.reasons ?? [], newReasons: y?.reasons ?? [] });
      }
    }
  }
  return { session, at, before: a.status, after: b.status, rows, total, omitted: total - rows.length };
}
