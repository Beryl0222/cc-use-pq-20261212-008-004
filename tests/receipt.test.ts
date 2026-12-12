import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { issue, parse, proofReport, verify } from "../src/custody/snapshot.js";
import { certifyPacket, studyPacket } from "../src/custody/transcript.js";
import { loadBytes, scanFile, workspace } from "../src/custody/read-files.js";
import { command } from "../src/main.js";
import { hash } from "../src/xml/tokenizer.js";
import { full, logs, project } from "../examples/fixtures.js";

function setup() {
  const f = project();
  const input = logs(f.sources);
  const receipt = issue(input, "training", 180);
  assert.ok(receipt);
  return { f, input, receipt };
}

test("certificate restores canonical data irrespective of frame boundaries", () => {
  const { f, receipt } = setup();
  const parsed = parse(JSON.parse(JSON.stringify(receipt)));
  assert.deepEqual(parsed, receipt);
  assert.deepEqual(parsed.material.map(row => [row.id, row.label, row.from, row.to]), [["moon", "月海 & 土星 🌙", 110, 119]]);
  assert.equal(parsed.enrolment, 4);
  assert.equal(parsed.session, "training");
  assert.equal(parsed.witnesses.length, 8);
  assert.match(parsed.digest, /^[0-9a-f]{64}$/);
  for (const size of [1, 2, 4, 13, 121, 1024]) {
    assert.deepEqual(verify(logs(f.sources, size), parsed), { valid: true });
  }
});

test("certificate fields, repeated evidence and reordered range are separate failures", () => {
  const { receipt, input } = setup();
  const invalidAmount = { ...receipt, enrolment: 3 };
  assert.deepEqual(verify(input, invalidAmount), { valid: false, reason: "certificate no longer agrees with its digest" });
  const changedBound = structuredClone(receipt);
  changedBound.witnesses[0].to = changedBound.witnesses[0].from;
  assert.throws(() => parse(changedBound), /origin end/);
  const repeated = structuredClone(receipt);
  repeated.witnesses.splice(1, 0, repeated.witnesses[0]);
  assert.throws(() => parse(repeated), /unique and ordered/);
  const altered = structuredClone(receipt);
  altered.material[0].evidence[0].canonical = hash("different");
  assert.throws(() => parse(altered), /not in certificate/);
  const empty = { ...receipt, material: [] };
  assert.throws(() => parse(empty), /certificate format/);
});

test("audit preserves lost or changed originals even when the same decision can be made again", () => {
  const { f, receipt } = setup();
  const refreshed = logs({ ...f.sources, teacher: f.sources.teacher.toReversed() });
  assert.deepEqual(verify(refreshed, receipt), { valid: false, reason: "snapshot witnesses have changed" });
  const origins = proofReport(refreshed, receipt, 1);
  assert.deepEqual(origins.totals, { present: 4, missing: 0, changed: 4 });
  assert.equal(origins.omitted, 7);
  const partial = logs({ ...f.sources, field: [f.capture] });
  assert.deepEqual(verify(partial, receipt), { valid: false, reason: "review is no longer definitive" });
  assert.deepEqual(proofReport(partial, receipt, 200).totals, { present: 7, missing: 1, changed: 0 });
});

test("study transcript only has expected canonical records and enforces actual emitted bytes", () => {
  const { f, input, receipt } = setup();
  const relevant = logs({ ...f.sources, alternate: [{ ...f.reservation, id: "foreign", session: "other" }] });
  const pack = studyPacket(relevant, receipt, 2000);
  assert.ok(pack.ready);
  assert.equal(pack.intended.length, 8);
  assert.equal(pack.scope, "training");
  assert.equal(pack.bytes, Buffer.byteLength(pack.xml));
  assert.ok(pack.bytes > pack.xml.length);
  assert.equal(pack.digest, hash(pack.xml));
  assert.deepEqual(certifyPacket(Buffer.from(pack.xml), receipt),
    { valid: true, rejected: 0, unexpected: [], missing: [], received: 8, session: "training" });
  assert.deepEqual(studyPacket(input, receipt, pack.bytes - 1),
    { ready: false, reason: "delivery byte ceiling exceeded", required: pack.bytes });
  assert.deepEqual(studyPacket(logs({ ...f.sources, field: [] }), receipt, 2000),
    { ready: false, reason: "certificate cannot be independently confirmed" });
  const truncated = certifyPacket(Buffer.from(pack.xml.slice(0, -3)), receipt);
  assert.equal(truncated.valid, false);
  assert.ok(truncated.rejected >= 1);
});

test("delivery verification detects repeated references and independently sourced mutations", () => {
  const { f, receipt } = setup();
  const material = Object.values(f.sources).flat();
  const repeated = certifyPacket(full([...material, f.capture]), receipt);
  assert.equal(repeated.valid, false);
  assert.deepEqual(repeated.unexpected, [{ id: "moon", kind: "capture" }]);
  assert.deepEqual(repeated.missing, []);
  const replacement = material.map(row => row.kind === "capture" ? { ...row, label: "different" } : row);
  const changed = certifyPacket(full(replacement), receipt);
  assert.equal(changed.valid, false);
  assert.deepEqual(changed.unexpected, [{ id: "moon", kind: "capture" }]);
  assert.equal(changed.missing.length, 1);
});

test("files remain bounded and normal CLI can issue, move and verify the same example", async t => {
  const { f, receipt } = setup();
  const directory = await mkdtemp(join(tmpdir(), "science-archive-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = await Promise.all(Object.entries(f.sources).map(async ([key, records]) => {
    const name = join(directory, key);
    await writeFile(name, full(records));
    return key + "=" + name;
  }));
  const certificate = join(directory, "saved.json");
  const saved = await command(["save", "1", "training", "180", certificate, ...paths]);
  assert.deepEqual(saved, { saved: true, certificate: receipt });
  assert.deepEqual(JSON.parse(await readFile(certificate, "utf-8")), receipt);
  assert.deepEqual(await command(["verify", "2048", certificate, ...paths]), { valid: true });
  await assert.rejects(command(["save", "2", "training", "180", certificate, ...paths]), /EEXIST/);
  const delivery = await command(["send", "4", certificate, "2000", ...paths]);
  assert.ok(delivery && typeof delivery === "object" && "xml" in delivery);
  const packet = join(directory, "packet.xml");
  await writeFile(packet, delivery.xml);
  const result = await command(["check", certificate, packet]);
  assert.ok(result && typeof result === "object" && "valid" in result && result.valid);
  await assert.rejects(workspace([paths[0], paths[0]], 1), /supplied twice/);
  await assert.rejects(workspace([], 1), /supply one/);
  await assert.rejects(workspace(["notanassignment"], 1), /id=path/);
  await assert.rejects(scanFile(directory, 4096, () => {}, 10), /size or type limit/);
  await assert.rejects(loadBytes(packet, 1), /size or type limit/);
  assert.deepEqual(await loadBytes(packet, 2000), Buffer.from(delivery.xml));
});

test("lack of a capture approval refuses certification while preserving the other source", () => {
  const { f, receipt } = setup();
  const before = logs({ ...f.sources, teacher: f.sources.teacher.filter(row => row.id !== f.captureReview.id) }, 1);
  assert.equal(issue(before, "training", 180), null);
  const located = proofReport(before, receipt, 200);
  const section = located.items.find(row => row.expected.origin === "field" && row.expected.ordinal === 1);
  assert.equal(section?.state, "present");
  assert.ok(located.totals.missing >= 1);
});
