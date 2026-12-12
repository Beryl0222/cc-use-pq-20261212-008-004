import { archive } from "../src/observations/archive.js";
import { fingerprint, serializeEvidence, type Session, type Capture, type Weather, type Lecturer, type Reservation, type Audit, type Evidence } from "../src/observations/schema.js";
import { readLog } from "../src/xml/ledger-reader.js";
import { hash } from "../src/xml/tokenizer.js";

export function fragments(raw: Buffer, n: number) {
  const list = [];
  for (let at = 0; at < raw.length; at += n) {
    list.push(raw.subarray(at, at + n));
  }
  return list;
}

export function full(rows: Evidence[]) {
  return Buffer.from("<log>\n" + rows.map(serializeEvidence).join("\n") + "\n</log>");
}

export function project() {
  const session: Session = { kind: "session", id: "training", classId: "class-a", telescope: "sky-one",
    starts: 100, until: 160, region: "north", limit: 5 };
  const capture: Capture = { kind: "capture", id: "moon", session: session.id, from: 110, to: 119,
    label: "月海 & 土星 🌙", signal: 72, imageDigest: hash("mock-image") };
  const sky: Weather = { kind: "weather", id: "clear-noon", telescope: session.telescope,
    from: 100, to: 160, clarity: 79, calibrator: "meter-z" };
  const authorize: Lecturer = { kind: "lecturer", id: "course-teacher-a", educator: "tutor-one", classId: session.classId,
    from: 109, to: 190, scope: "capture" };
  const authorizeGroup: Lecturer = { ...authorize, id: "course-teacher-b", educator: "tutor-two", scope: "session" };
  const captureReview: Audit = { kind: "audit", id: "readback-moon", target: capture.id, at: 122, observer: authorize.educator,
    outcome: "accepted", snapshot: fingerprint(capture) };
  const sessionReview: Audit = { ...captureReview, id: "readback-class", target: session.id, at: 170, observer: authorizeGroup.educator,
    snapshot: fingerprint(session) };
  const reservation: Reservation = { kind: "reservation", id: "app-one", classId: session.classId, learner: "pupil-one",
    session: session.id, created: 85, seats: 4 };
  const sources = {
    session: [session, reservation],
    field: [capture, sky],
    teacher: [authorize, authorizeGroup, captureReview, sessionReview],
  };
  return { session, capture, sky, authorize, authorizeGroup, captureReview, sessionReview, reservation, sources };
}

export function logs(sources: Record<string, Evidence[]>, n = 17) {
  return archive(Object.entries(sources).map(([source, values]) => readLog(source, fragments(full(values), n))));
}
