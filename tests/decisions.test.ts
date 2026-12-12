import assert from "node:assert/strict";
import test from "node:test";
import { hash } from "../src/xml/tokenizer.js";
import { fingerprint, type Audit } from "../src/observations/schema.js";
import { archive } from "../src/observations/archive.js";
import { readLog } from "../src/xml/ledger-reader.js";
import { locateOrigin, provenanceDiff } from "../src/observations/reconcile.js";
import { assess } from "../src/lesson/review.js";
import { approve } from "../src/lesson/approval.js";
import { skyWindow } from "../src/lesson/weather.js";
import { seatAssignments } from "../src/lesson/roster.js";
import { classReport, differences, instrumentReport } from "../src/lesson/registry.js";
import { instructorWindows, learnerHistory, sourceDependencies } from "../src/lesson/explain.js";
import { full, logs, project } from "../examples/fixtures.js";

const session = "training";
const at = 180;

test("review composes records, weather, authorities and seat claims with actual supporting witnesses", () => {
  const fixture = project();
  const data = logs(fixture.sources, 1);
  const x = assess(data, session, at);
  assert.equal(x.status, "ready");
  assert.deepEqual(assess(logs(fixture.sources, 193), session, at), x);
  assert.equal(x.classId, "class-a");
  assert.equal(x.evaluation.state, "approved");
  assert.equal(x.records.length, 1);
  assert.equal(x.records[0].state, "verified");
  assert.deepEqual(x.records[0].reasons, []);
  assert.equal(x.enrolled.enrolled, 4);
  assert.equal(x.evidence.length, 8);
});

test("disputes index original ranges and keep identical records only once", () => {
  const f = project();
  const copied = logs({ ...f.sources, extras: [f.capture] });
  assert.equal(copied.captures.get(session)?.length, 1);
  assert.equal(copied.captures.get(session)?.[0].witnesses.length, 2);
  const condition = { ...f.capture, label: "other title" };
  const conflicted = logs({ ...f.sources, extras: [condition] });
  assert.equal(conflicted.captures.get(session)?.length ?? 0, 0);
  assert.equal(conflicted.conflicts.get(f.capture.id)?.length, 2);
  const location = locateOrigin(conflicted, "extras", 1);
  assert.equal(location.status, "disputed-record");
  const delta = provenanceDiff(copied, conflicted, 1);
  assert.equal(delta.totals.disputed, 1);
  assert.equal(delta.changes[0].id, f.capture.id);
  const result = assess(conflicted, session, at);
  assert.equal(result.status, "pending");
  if (result.status === "pending") {
    assert.ok(result.problems.includes("session has competing capture record"));
  }
});

test("capture evidence distinguishes absence, opacity, and incompatible overlapping reports", () => {
  const f = project();
  const variants = [
    { records: [{ ...f.sky, from: 111 }], reason: "unobserved" },
    { records: [{ ...f.sky, clarity: 69 }], reason: "opaque" },
    { records: [f.sky, { ...f.sky, id: "other-forecast", clarity: 75 }], reason: "contested" },
    { records: [f.sky, { ...f.sky, id: "foreign", telescope: "different", clarity: 10 }], reason: null },
  ];
  for (const { records, reason } of variants) {
    const data = logs({ ...f.sources, field: [f.capture, ...records] });
    const checked = assess(data, session, at);
    assert.notEqual(checked.status, "unknown");
    if (checked.status !== "unknown") {
      const first = checked.records[0];
      assert.equal(first.state, reason ? "pending" : "verified");
      assert.equal(first.weather.some(row => row.state === reason), Boolean(reason));
      assert.equal(first.reasons[0], reason ? "weather does not verify the entire capture" : undefined);
    }
  }
});

test("weather window boundary is half-open and compatible windows can bridge a capture", () => {
  const f = project();
  const base = { ...f.sources, field: [f.capture, { ...f.sky, to: 113 }, { ...f.sky, id: "second", from: 113 }] };
  const good = skyWindow(logs(base, 1), f.session.telescope, 110, 119, 70);
  assert.deepEqual(good.ranges.map(row => [row.from, row.to, row.state]), [[110, 113, "clear"], [113, 119, "clear"]]);
  assert.equal(good.suitable, true);
  const altered = { ...f.sources, field: [f.capture, { ...f.sky, to: 112 }, { ...f.sky, id: "second", from: 113 }] };
  const missing = skyWindow(logs(altered, 1), f.session.telescope, 110, 119, 70);
  assert.deepEqual(missing.ranges.map(row => [row.from, row.to, row.state]),
    [[110, 112, "clear"], [112, 113, "unobserved"], [113, 119, "clear"]]);
  assert.equal(missing.suitable, false);
  assert.throws(() => skyWindow(logs(base), f.session.telescope, 119, 119, 70), /outside teaching time/);
});

test("research clips have chronological overlap and sensitivity safeguards", () => {
  const f = project();
  const c = { ...f.capture, id: "new-capture", from: 118, to: 127, signal: 35 };
  const classroom = logs({ ...f.sources, field: [f.capture, f.sky, c] });
  const x = assess(classroom, session, at);
  assert.equal(x.status, "pending");
  assert.equal(x.overlapCount, 1);
  assert.ok(x.records[0].reasons.includes("simultaneous captures of the same instrument"));
  assert.ok(x.records[1].reasons.includes("insufficient independent signal"));
  assert.ok(x.records[1].reasons.includes("capture audit missing"));
  assert.deepEqual(x.records.map(row => row.id), [f.capture.id, c.id]);
  const late = assess(logs(f.sources), session, 103);
  assert.equal(late.status, "pending");
  assert.ok(late.records[0].reasons.includes("capture is after review cutoff"));
  assert.ok(late.problems.includes("teaching slot has not ended"));
});

test("approval seeks an authorized observer with matching time and snapshot", () => {
  const f = project();
  const candidates = [
    { row: { ...f.captureReview, observer: "phantom" }, reason: "no independent assignment for this review" },
    { row: { ...f.captureReview, at: 118 }, reason: "review precedes observed outcome" },
    { row: { ...f.captureReview, at: at + 1 }, reason: "later than requested review" },
    { row: { ...f.captureReview, snapshot: hash("old") }, reason: "stale subject snapshot" },
  ];
  for (const { row, reason } of candidates) {
    const next = { ...f.sources, teacher: [f.authorize, f.authorizeGroup, row, f.sessionReview] };
    const data = logs(next);
    const check = approve(data, f.session, f.capture, at);
    assert.equal(check.state, "missing");
    assert.deepEqual(check.rejected, [{ id: row.id, reason }]);
    assert.equal(assess(data, session, at).status, "pending");
  }
});

test("due independent decisions can refuse, supersede, or contest earlier approval", () => {
  const f = project();
  const later: Audit = { ...f.captureReview, id: "refused-late", at: 130, outcome: "rejected" };
  const current = logs({ ...f.sources, teacher: [...f.sources.teacher, later] });
  assert.equal(approve(current, f.session, f.capture, 129).state, "approved");
  assert.equal(approve(current, f.session, f.capture, 130).state, "refused");
  const competing: Audit = { ...later, id: "accepted-late", outcome: "accepted" };
  const racing = logs({ ...f.sources, teacher: [...f.sources.teacher, later, competing] });
  assert.equal(approve(racing, f.session, f.capture, at).state, "conflicting");
  const journal = { ...f.sources, late: [later, { ...later, outcome: "accepted" as const }] };
  const conflicted = approve(logs(journal), f.session, f.capture, at);
  assert.equal(conflicted.state, "conflicting");
  assert.ok(conflicted.witnesses.some(row => row.origin === "late"));
  assert.deepEqual(conflicted.observers, ["tutor-one"]);
});

test("overlapping instructor roles are rejected and can be localized without changing the seat record", () => {
  const f = project();
  const ambiguous = { ...f.authorize, id: "extra-role", from: 120, to: 125 };
  const data = logs({ ...f.sources, supplementary: [ambiguous] });
  const report = instructorWindows(data, "class-a", "tutor-one", "capture", 100, 190, 2);
  assert.deepEqual(report.totals, { qualified: 76, absent: 9, ambiguous: 5 });
  assert.equal(report.omitted, 2);
  assert.equal(report.windows[1].status, "qualified");
  const result = assess(data, session, 180);
  assert.equal(result.status, "pending");
  assert.equal(result.enrolled.enrolled, 4);
  assert.equal(result.records[0].audit.state, "missing");
  assert.throws(() => instructorWindows(data, "class-a", "tutor-one", "capture", 190, 100, 2), /instructor period/);
});

test("seats assigned in temporal sequence and only for the appropriate class", () => {
  const f = project();
  const later = { ...f.reservation, id: "new", learner: "pupil-two", created: 90, seats: 2 };
  const duplicate = { ...f.reservation, id: "copy", created: 91, seats: 1 };
  const outsider = { ...f.reservation, id: "misrouted", classId: "different", created: 70 };
  const newcomer = { ...f.reservation, id: "small", learner: "pupil-three", seats: 1, created: 94 };
  const data = logs({ ...f.sources, late: [outsider, newcomer, duplicate, later] });
  const seats = seatAssignments(data, f.session);
  assert.equal(seats.enrolled, 5);
  assert.deepEqual(seats.accepted.map(row => row.id), ["app-one", "small"]);
  assert.deepEqual(seats.waiting.map(row => [row.id, row.reason]), [
    ["misrouted", "incorrect class or late reservation"], ["new", "not enough seats"], ["copy", "another reservation for learner"],
  ]);
  const forPupil = learnerHistory(data, "class-a", "pupil-two", at, 2);
  assert.equal(forPupil.pending, 1);
  assert.equal(forPupil.confirmed, 0);
  assert.deepEqual(forPupil.rows[0].reasons, ["not enough seats"]);
});

test("retained source range can be queried without mistaking origination identity for review", () => {
  const f = project();
  const original = logs(f.sources, 1);
  const use = sourceDependencies(original, session, at, 2);
  assert.ok(use.ok);
  assert.equal(use.total, 3);
  assert.equal(use.hidden, 1);
  assert.deepEqual(use.summary[0].captures, ["moon"]);
  assert.equal(use.summary[0].from, 6);
  assert.ok(use.summary[0].to > use.summary[0].from);
  assert.deepEqual(sourceDependencies(original, "arbitrary", at, 1), { ok: false, session: "arbitrary", conflicting: [] });
  assert.equal(locateOrigin(original, "field", 1).status, "verified-record");
  assert.equal(locateOrigin(original, "field", 3).status, "record-not-indexed");
  assert.equal(locateOrigin(original, "other", 1).status, "unknown-source");
});

test("sessions sharing a real instrument report intersection but not adjacent times", () => {
  const f = project();
  const next = { ...f.session, id: "other", starts: 152, until: 170 };
  const later = { ...f.session, id: "later", starts: 170, until: 180 };
  const data = logs({ ...f.sources, classrooms: [later, next] });
  const x = instrumentReport(data, "sky-one", 100, 190, 1);
  assert.equal(x.sessionCount, 3);
  assert.equal(x.overlapCount, 1);
  assert.equal(x.overlapMinutes, 8);
  assert.deepEqual(x.overlapping.map(row => [row.sessionA, row.sessionB, row.from, row.to]), [["training", "other", 152, 160]]);
  const list = classReport(data, "class-a", 169, 1);
  assert.deepEqual(list.totals, { planned: 1, ready: 0, pending: 2, conflicts: 0 });
  assert.equal(list.omitted, 1);
});

test("archive diff explains effect of provenance changes and missing evidence", () => {
  const f = project();
  const before = logs(f.sources);
  const after = logs({ ...f.sources, field: [{ ...f.capture, label: "revised" }, f.sky] });
  const result = differences(before, after, session, at, 1);
  assert.equal(result.total, 1);
  assert.equal(result.before, "ready");
  assert.equal(result.after, "pending");
  assert.deepEqual(result.rows[0].newReasons, ["capture audit missing"]);
  assert.equal(provenanceDiff(before, after, 1).totals.replaced, 1);
  const copy = readLog("field", [full(f.sources.field)]);
  assert.throws(() => archive([copy, copy]), /used twice/);
});

test("conflicting reports at the same source identity cannot be averaged", () => {
  const f = project();
  const ledger = logs({ ...f.sources, mirror: [{ ...f.sky, clarity: 90 }] });
  const observed = skyWindow(ledger, f.session.telescope, 110, 119, 70);
  assert.equal(observed.suitable, false);
  assert.deepEqual(observed.ranges.map(row => [row.state, row.clarity]), [["contested", null]]);
  assert.deepEqual(observed.references.map(row => row.origin), ["field", "mirror"]);
  assert.equal(assess(ledger, session, at).status, "pending");
});

test("same canonical event at a new location records a move and a missing event stays missing", () => {
  const f = project();
  const original = logs(f.sources);
  const revised = logs({ ...f.sources, field: [f.sky, f.capture], session: [f.session] });
  const report = provenanceDiff(original, revised, 2);
  assert.deepEqual(report.totals, { added: 0, lost: 1, replaced: 0, disputed: 0, recovered: 0, moved: 2 });
  assert.equal(report.total, 3);
  assert.equal(report.omitted, 1);
  assert.equal(report.changes[0].id, f.reservation.id);
  assert.equal(report.changes[0].state, "lost");
  assert.throws(() => provenanceDiff(original, revised, 201), /source change limit/);
});

test("unknown session and conflicts remain independently reportable", () => {
  const f = project();
  const data = logs({ ...f.sources, extra: [{ ...f.session, region: "different" }] });
  const status = assess(data, session, at);
  assert.equal(status.status, "unknown");
  assert.equal(status.conflicts.length, 1);
  assert.equal(status.conflicts[0].evidence.length, 2);
  assert.equal(classReport(data, "class-a", 180, 10).totals.conflicts, 1);
  assert.throws(() => assess(data, "bad id", 180), /invalid record identifier/);
  assert.throws(() => assess(data, session, -1), /review minute/);
});
