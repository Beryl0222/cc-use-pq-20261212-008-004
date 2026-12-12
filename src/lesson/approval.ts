import type { Audit, Evidence, Original, Session, SignedItem } from "../observations/schema.js";
import { fingerprint } from "../observations/schema.js";
import { dedup, type Collection } from "../observations/archive.js";

interface Choice {
  state: "approved" | "refused" | "missing" | "conflicting";
  rejected: { id: string; reason: string }[];
  witnesses: Original[];
  observers: string[];
}

function dismissal(collection: Collection, session: Session, target: Evidence, at: number, row: Audit) {
  if (row.at > at) {
    return "later than requested review";
  }
  if (row.at < (target.kind === "capture" ? target.to : session.until)) {
    return "review precedes observed outcome";
  }
  if (row.snapshot !== fingerprint(target)) {
    return "stale subject snapshot";
  }
  const staff = collection.attestations.get(row.observer)?.filter(item => item.record.classId === session.classId
    && item.record.scope === target.kind && item.record.from <= row.at && item.record.to > row.at) ?? [];
  if (staff.length !== 1) {
    return "no independent assignment for this review";
  }
  const unsettled = Array.from(collection.conflicts.values()).some(items => items.some(item =>
    item.record.kind === "lecturer" && item.record.educator === row.observer && item.record.classId === session.classId
    && item.record.scope === target.kind && item.record.from <= row.at && item.record.to > row.at));
  return unsettled ? "competing independent assignments" : null;
}

export function approve(collection: Collection, session: Session, target: Evidence, at: number): Choice {
  if (target.kind !== "capture" && target.kind !== "session") {
    throw new RangeError("unsupported audit target");
  }
  const rows = collection.audits.get(target.id) ?? [];
  const rejected = [];
  const fit: SignedItem<Audit>[] = [];
  let latest = 0;
  for (const current of rows) {
    const issue = dismissal(collection, session, target, at, current.record);
    if (issue) {
      rejected.push({ id: current.record.id, reason: issue });
    } else {
      fit.push(current);
      latest = Math.max(latest, current.record.at);
    }
  }
  const matching = fit.filter(row => row.record.at === latest);
  const decisions = new Set(matching.map(row => row.record.outcome));
  const competing = Array.from(collection.conflicts.values()).flat().filter(row =>
    row.record.kind === "audit" && row.record.target === target.id && row.record.at >= latest && row.record.at <= at);
  const state = competing.length || decisions.size > 1 ? "conflicting" : !decisions.size ? "missing"
    : decisions.has("accepted") ? "approved" : "refused";
  const observers = Array.from(new Set(matching.map(row => row.record.observer))).sort();
  const related = matching.flatMap(row => (collection.attestations.get(row.record.observer) ?? []).filter(item =>
    item.record.classId === session.classId && item.record.scope === target.kind
    && item.record.from <= row.record.at && item.record.to > row.record.at).flatMap(item => item.witnesses));
  return { state, rejected, observers,
    witnesses: dedup([...matching.flatMap(row => row.witnesses), ...related, ...competing.flatMap(row => row.witnesses)]) };
}
