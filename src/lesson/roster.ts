import { dedup, type Collection } from "../observations/archive.js";
import type { Session } from "../observations/schema.js";

export function seatAssignments(collection: Collection, session: Session) {
  const registrations = collection.registrations.get(session.id) ?? [];
  const accepted = [];
  const waiting = [];
  const references = [];
  const decided = new Set<string>();
  let enrolled = 0;
  for (const row of registrations.toSorted((a, b) => a.record.created - b.record.created
    || a.record.id.localeCompare(b.record.id, "en"))) {
    const { id, learner, seats, classId, created } = row.record;
    references.push(...row.witnesses);
    if (classId !== session.classId || created >= session.starts) {
      waiting.push({ id, learner, seats, reason: "incorrect class or late reservation" });
    } else if (decided.has(learner)) {
      waiting.push({ id, learner, seats, reason: "another reservation for learner" });
    } else if (seats + enrolled > session.limit) {
      waiting.push({ id, learner, seats, reason: "not enough seats" });
      decided.add(learner);
    } else {
      decided.add(learner);
      accepted.push({ id, learner, seats });
      enrolled += seats;
    }
  }
  const competing = Array.from(collection.conflicts.values()).flat().filter(row =>
    row.record.kind === "reservation" && row.record.session === session.id);
  return { capacity: session.limit, enrolled, accepted, waiting,
    conflicted: competing.map(row => row.record.id), references: dedup(references.concat(competing.flatMap(row => row.witnesses))) };
}
