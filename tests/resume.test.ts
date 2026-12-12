import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readLog } from "../src/xml/ledger-reader.js";
import { archive } from "../src/observations/archive.js";
import { issue, receiptAnchor, verify } from "../src/custody/snapshot.js";
import { resumeStation, resumeWorkspace, describeResume, type ResumeCommandResult } from "../src/custody/resume.js";
import { readWorkspaceLogs } from "../src/custody/read-files.js";
import { command } from "../src/main.js";
import { full, fragments, logs, project } from "../examples/fixtures.js";
import type { Evidence } from "../src/observations/schema.js";

async function makeDir(label: string) {
  const directory = await mkdtemp(join(tmpdir(), "resume-" + label + "-"));
  return directory;
}

/** Build a continuous multi-record log, then cut it mid multibyte character. */
function interruptedProject() {
  const f = project();
  const records = [f.session, f.reservation, f.capture, f.sky, f.authorize, f.authorizeGroup,
    f.captureReview, f.sessionReview];
  const raw = full(records);
  const labelText = Buffer.from("月海");
  const cut = raw.indexOf(labelText) + 1; // keep the first of three bytes of 月
  assert.equal(raw[cut - 1], 0xe6);
  const head = raw.subarray(0, cut);
  return { f, records, raw, cut, head };
}

test("half-multibyte head recovers through overlap without a second eligible observation", async t => {
  const directory = await makeDir("half");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { f, raw, cut, head } = interruptedProject();
  const resumeAt = raw.lastIndexOf(Buffer.from("<capture"), cut);
  const continuation = raw.subarray(resumeAt);
  const headPath = join(directory, "field-head");
  const continuationPath = join(directory, "field-tail");
  await writeFile(headPath, head);
  await writeFile(continuationPath, continuation);

  const result = await resumeStation({ station: "field", headPath, continuationPath });
  assert.equal(result.status, "anchored");
  if (result.status !== "anchored") {
    return;
  }
  const report = describeResume(result);
  assert.equal(report.resumeAt, resumeAt);
  assert.equal(report.stop, cut);
  assert.deepEqual(report.unexplained, { from: resumeAt, to: cut });
  assert.equal(report.overlapBytes, cut - resumeAt);
  assert.ok(report.headFaults.some(row => /unfinished|incomplete/.test(row.reason)));

  // The reanchored stream equals one continuous read of the same material,
  // under every chunk boundary.
  const control = readLog("field", fragments(raw, 7));
  assert.deepEqual(result.log, control);
  assert.deepEqual(result.log.entries.map(row => row.record.id), control.entries.map(row => row.record.id));
  assert.equal(result.log.entries.length, 8);

  // The capture is the single straddling record: exactly one witness, not two.
  const capture = result.log.entries.find(row => row.record.id === f.capture.id)!;
  assert.equal(capture.witnesses.length, 1);
  assert.equal(result.recovered.length, 1);
  assert.equal(result.recovered[0].ordinal, capture.witnesses[0].ordinal);
  assert.equal(result.recovered[0].straddlesStop, true);
  assert.ok(result.appended.length >= 1);
  const continuousWitness = capture.witnesses[0];
  assert.equal(continuousWitness.from, raw.indexOf(Buffer.from("<capture")));
});

test("held receipt stays valid after resumption and final receipt matches a continuous read", async t => {
  const directory = await makeDir("receipt");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = project();
  // Three stations; interrupt the field station mid capture, others are whole.
  const fieldRaw = full([f.capture, f.sky]);
  const cut = fieldRaw.indexOf(Buffer.from("月海")) + 2; // two of three bytes of 月
  const resumeAt = fieldRaw.lastIndexOf(Buffer.from("<capture"), cut);
  const fieldHead = fieldRaw.subarray(0, cut);
  const fieldTail = fieldRaw.subarray(resumeAt);

  const paths: Record<string, string> = {};
  for (const [key, values] of Object.entries(f.sources)) {
    if (key === "field") {
      continue;
    }
    paths[key] = join(directory, key);
    await writeFile(paths[key], full(values as Evidence[]));
  }
  const headPath = join(directory, "field-head");
  const tailPath = join(directory, "field-tail");
  await writeFile(headPath, fieldHead);
  await writeFile(tailPath, fieldTail);

  // Receipt held from a complete earlier read of all three stations.
  const complete = logs(f.sources, 13);
  const held = issue(complete, "training", 180);
  assert.ok(held);
  const receiptPath = join(directory, "held.json");
  await writeFile(receiptPath, JSON.stringify(held));

  const companions = Object.entries(paths).map(([id, path]) => id + "=" + path);
  const resumed = await resumeWorkspace({ station: "field", headPath, continuationPath: tailPath }, companions, 4096);
  assert.ok(resumed.collection);
  if (!resumed.collection) {
    return;
  }
  const anchor = receiptAnchor(resumed.collection, held);
  assert.deepEqual(anchor, { valid: true, digest: held!.digest, session: "training", witnesses: held!.witnesses.length });

  // Continuous control: same material read as one whole file per station.
  const controlDir = await makeDir("control");
  t.after(() => rm(controlDir, { recursive: true, force: true }));
  const controlPaths: string[] = [];
  for (const [key, values] of Object.entries(f.sources)) {
    const p = join(controlDir, key);
    await writeFile(p, key === "field" ? fieldRaw : full(values as Evidence[]));
    controlPaths.push(key + "=" + p);
  }
  const controlCollection = await readWorkspaceLogs(controlPaths, 37);
  const finalReceipt = issue(resumed.collection, "training", 180);
  const controlReceipt = issue(archive(controlCollection), "training", 180);
  assert.ok(finalReceipt);
  assert.deepEqual(finalReceipt, controlReceipt);
  assert.deepEqual(verify(resumed.collection, finalReceipt), { valid: true });
});

test("same station carrying different material is rejected as a mismatch, not a second record", async t => {
  const directory = await makeDir("mismatch");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { raw, cut, head } = interruptedProject();
  const resumeAt = raw.lastIndexOf(Buffer.from("<capture"), cut);
  const honest = raw.subarray(resumeAt);
  // A different document reusing the same station identity and same shape.
  const altered = Buffer.concat([honest.subarray(0, 5), Buffer.from("XY"), honest.subarray(7)]);
  const headPath = join(directory, "head");
  const tailPath = join(directory, "tail");
  await writeFile(headPath, head);
  await writeFile(tailPath, altered);

  const result = await resumeStation({ station: "field", headPath, continuationPath: tailPath });
  assert.equal(result.status, "material-mismatch");
  if (result.status !== "material-mismatch") {
    return;
  }
  const report = describeResume(result);
  assert.equal(report.status, "material-mismatch");
  assert.equal(report.acceptedRecords, 0);
  assert.equal(report.firstDifference, resumeAt + 5);
  assert.notEqual(report.digest.headTail, report.digest.continuationPrefix);
  assert.deepEqual(report.unexplained, { from: resumeAt, to: cut });

  const workspaceResume = await resumeWorkspace(
    { station: "field", headPath, continuationPath: tailPath }, [], 1024);
  assert.equal(workspaceResume.collection, null);
  assert.equal(workspaceResume.report.status, "material-mismatch");
});

test("a truncated continuation with no usable overlap reports the unexplained head range", async t => {
  const directory = await makeDir("truncated");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { raw, cut, head } = interruptedProject();
  const resumeAt = raw.lastIndexOf(Buffer.from("<capture"), cut);
  const overlap = cut - resumeAt;
  const shortTail = raw.subarray(resumeAt, cut - 1); // shorter than the overlap
  assert.ok(shortTail.length < overlap);
  const headPath = join(directory, "head");
  const tailPath = join(directory, "tail");
  await writeFile(headPath, head);
  await writeFile(tailPath, shortTail);
  const result = await resumeStation({ station: "field", headPath, continuationPath: tailPath });
  assert.equal(result.status, "material-mismatch");
  if (result.status === "material-mismatch") {
    assert.equal(result.continuationBytes, shortTail.length);
    assert.deepEqual(result.unexplained, { from: resumeAt, to: cut });
  }
});

test("full replay and duplication checks match continuous ingestion across chunk sizes", async t => {
  const directory = await makeDir("replay");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = project();
  const raw = full([f.capture, f.sky]);
  // Cut inside a tag instead of inside multibyte text.
  const cut = raw.indexOf(Buffer.from("signal=")) + 4;
  const resumeAt = raw.lastIndexOf(Buffer.from("<capture"), cut);
  const headPath = join(directory, "head");
  const tailPath = join(directory, "tail");
  await writeFile(headPath, raw.subarray(0, cut));
  await writeFile(tailPath, raw.subarray(resumeAt));

  for (const chunk of [1, 2, 3, 17, 64, 4096]) {
    const result = await resumeStation({ station: "field", headPath, continuationPath: tailPath });
    assert.equal(result.status, "anchored");
    if (result.status !== "anchored") {
      continue;
    }
    const control = readLog("field", fragments(raw, chunk));
    assert.deepEqual(result.log, control);
    // Duplicate overlap must not create duplicate ordinals or witnesses.
    const ids = result.log.entries.flatMap(row => row.witnesses.map(w => w.ordinal));
    assert.equal(new Set(ids).size, ids.length);
  }
});

test("every cut through the three-byte character reconstructs the continuous stream", async t => {
  const directory = await makeDir("allcuts");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { raw } = interruptedProject();
  const labelStart = raw.indexOf(Buffer.from("月海"));
  const opener = raw.lastIndexOf(Buffer.from("<capture"), labelStart);
  for (const cut of [labelStart + 1, labelStart + 2, labelStart + 3]) {
    const headPath = join(directory, "head-" + cut);
    const tailPath = join(directory, "tail-" + cut);
    await writeFile(headPath, raw.subarray(0, cut));
    await writeFile(tailPath, raw.subarray(opener));
    const result = await resumeStation({ station: "field", headPath, continuationPath: tailPath });
    assert.equal(result.status, "anchored", "cut " + cut + " must anchor");
    if (result.status !== "anchored") {
      continue;
    }
    assert.deepEqual(result.log, readLog("field", [raw]));
    assert.equal(result.log.entries.find(row => row.record.id === "moon")!.witnesses.length, 1);
  }
});

test("a clean cut on a record boundary appends with zero overlap and no mismatch", async t => {
  const directory = await makeDir("clean");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = project();
  const raw = full([f.capture, f.sky]);
  const cut = raw.indexOf(Buffer.from("<weather")); // boundary between records
  const headPath = join(directory, "head");
  const tailPath = join(directory, "tail");
  await writeFile(headPath, raw.subarray(0, cut));
  await writeFile(tailPath, raw.subarray(cut));
  const result = await resumeStation({ station: "field", headPath, continuationPath: tailPath });
  assert.equal(result.status, "anchored");
  if (result.status !== "anchored") {
    return;
  }
  assert.equal(result.marker.overlapBytes, 0);
  assert.deepEqual(result.unexplained, { from: cut, to: cut });
  assert.deepEqual(result.log, readLog("field", [raw]));
  assert.equal(result.appended.length, 1);
});

test("resumed provenance ordinals and byte ranges are identical to one continuous read", async t => {
  const directory = await makeDir("provenance");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = project();
  const raw = full([f.capture, f.sky]);
  const cut = raw.indexOf(Buffer.from("月海")) + 1;
  const opener = raw.lastIndexOf(Buffer.from("<capture"), cut);
  const headPath = join(directory, "head");
  const tailPath = join(directory, "tail");
  await writeFile(headPath, raw.subarray(0, cut));
  await writeFile(tailPath, raw.subarray(opener));
  const result = await resumeStation({ station: "field", headPath, continuationPath: tailPath });
  assert.equal(result.status, "anchored");
  if (result.status !== "anchored") {
    return;
  }
  const control = readLog("field", [raw]);
  const resumedWitnesses = result.log.entries.flatMap(row => row.witnesses).map(w =>
    w.origin + "/" + w.ordinal + "@" + w.from + "-" + w.to);
  const controlWitnesses = control.entries.flatMap(row => row.witnesses).map(w =>
    w.origin + "/" + w.ordinal + "@" + w.from + "-" + w.to);
  assert.deepEqual(resumedWitnesses, controlWitnesses);
});

test("resume CLI issues held and final receipts, and refuses a mismatched station", async t => {
  const directory = await makeDir("cli");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = project();
  const fieldRaw = full([f.capture, f.sky]);
  const cut = fieldRaw.indexOf(Buffer.from("月海")) + 1;
  const resumeAt = fieldRaw.lastIndexOf(Buffer.from("<capture"), cut);
  const headPath = join(directory, "field-head");
  const tailPath = join(directory, "field-tail");
  await writeFile(headPath, fieldRaw.subarray(0, cut));
  await writeFile(tailPath, fieldRaw.subarray(resumeAt));
  const companionPaths: string[] = [];
  for (const [key, values] of Object.entries(f.sources)) {
    if (key === "field") {
      continue;
    }
    const p = join(directory, key);
    await writeFile(p, full(values as Evidence[]));
    companionPaths.push(key + "=" + p);
  }
  const held = issue(logs(f.sources), "training", 180)!;
  const receiptPath = join(directory, "held.json");
  await writeFile(receiptPath, JSON.stringify(held));

  const output = (await command(["resume", "4096", "field", headPath, tailPath, receiptPath,
    "training", "180", ...companionPaths])) as ResumeCommandResult;
  assert.equal(output.resume.status, "anchored");
  assert.deepEqual(output.heldReceipt!.valid, true);
  assert.ok(output.finalReceipt);
  assert.equal(output.finalReceipt!.digest, held.digest);

  const badTail = join(directory, "bad-tail");
  await writeFile(badTail, Buffer.concat([Buffer.from("zz"), fieldRaw.subarray(resumeAt + 2)]));
  const refused = (await command(["resume", "4096", "field", headPath, badTail, receiptPath,
    "training", "180", ...companionPaths])) as ResumeCommandResult;
  assert.equal(refused.resume.status, "material-mismatch");
  assert.equal(refused.heldReceipt, null);
  assert.equal(refused.finalReceipt, null);
});
