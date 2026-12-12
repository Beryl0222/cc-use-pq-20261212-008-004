import { code, count, type Original } from "../observations/schema.js";
import { dedup, type Collection } from "../observations/archive.js";
import { approve } from "./approval.js";
import { captureSky } from "./weather.js";
import { seatAssignments } from "./roster.js";

function unusual(collection: Collection, session: string) {
  const issues = [];
  for (const [id, rows] of collection.conflicts) {
    if (id === session || rows.some(row => row.record.kind === "capture" && row.record.session === session)) {
      issues.push({ id, evidence: dedup(rows.flatMap(row => row.witnesses)) });
    }
  }
  return issues.sort((a, b) => a.id.localeCompare(b.id, "en"));
}

export function assess(collection: Collection, sessionId: string, at: number) {
  code(sessionId);
  count(at, 0, 1_000_000, "review minute");
  const named = collection.values.get(sessionId);
  const conflict = unusual(collection, sessionId);
  if (named?.record.kind !== "session") {
    return { status: "unknown" as const, session: sessionId, conflicts: conflict };
  }
  const session = named.record;
  const enrolled = seatAssignments(collection, session);
  const evaluation = approve(collection, session, session, at);
  const overlapping = [];
  const recent = collection.captures.get(sessionId) ?? [];
  const ordered = recent.toSorted((x, y) => x.record.from - y.record.from || x.record.id.localeCompare(y.record.id, "en"));
  if (ordered.length > 512) {
    throw new RangeError("too many captures for one session");
  }
  const overlaps = new Map<string, string[]>();
  let current: typeof ordered = [];
  for (const row of ordered) {
    current = current.filter(item => item.record.to > row.record.from);
    for (const earlier of current) {
      const first = earlier.record.id;
      const next = row.record.id;
      overlapping.push({ first, next, at: row.record.from });
      overlaps.set(first, [...(overlaps.get(first) ?? []), next]);
      overlaps.set(next, [...(overlaps.get(next) ?? []), first]);
    }
    current.push(row);
  }
  const records = [];
  const evidence: Original[] = [...named.witnesses, ...evaluation.witnesses, ...enrolled.references];
  for (const row of ordered) {
    const raw = row.record;
    const reasons: string[] = [];
    if (raw.signal < 40) {
      reasons.push("insufficient independent signal");
    }
    if (at < raw.to) {
      reasons.push("capture is after review cutoff");
    }
    if (overlaps.has(raw.id)) {
      reasons.push("simultaneous captures of the same instrument");
    }
    const covered = captureSky(collection, session, raw);
    if (!covered.suitable) {
      reasons.push(covered.reason!);
    }
    const judgment = approve(collection, session, raw, at);
    if (judgment.state !== "approved") {
      reasons.push("capture audit " + judgment.state);
    }
    const witnesses = dedup([...row.witnesses, ...covered.references, ...judgment.witnesses]);
    evidence.push(...witnesses);
    records.push({ id: raw.id, label: raw.label, from: raw.from, to: raw.to, signal: raw.signal,
      state: reasons.length ? "pending" : "verified", reasons, witnesses, weather: covered.ranges, audit: judgment });
  }
  const problems = [];
  if (session.until > at) {
    problems.push("teaching slot has not ended");
  }
  if (evaluation.state !== "approved") {
    problems.push("session review " + evaluation.state);
  }
  if (enrolled.conflicted.length) {
    problems.push("class roster has competing records");
  }
  if (!enrolled.enrolled) {
    problems.push("no independent learner registration");
  }
  if (conflict.length) {
    problems.push("session has competing capture record");
  }
  if (!records.length || records.some(row => row.state !== "verified")) {
    problems.push("some observation material has not qualified");
  }
  return { status: problems.length ? "pending" as const : "ready" as const, session: sessionId,
    classId: session.classId, region: session.region, telescope: session.telescope, at,
    evidence: dedup(evidence), records, enrolled, evaluation, problems, conflicts: conflict,
    overlapCount: overlapping.length };
}
