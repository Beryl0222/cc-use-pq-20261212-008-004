import assert from "node:assert/strict";
import test from "node:test";
import { hash, limits, Tokenizer, type Token, unescapeXml } from "../src/xml/tokenizer.js";
import { DocumentStream, readLog } from "../src/xml/ledger-reader.js";
import { parseEvidence, serializeEvidence, fingerprint } from "../src/observations/schema.js";
import { archive, sourceStatus } from "../src/observations/archive.js";
import { fragments, full, project } from "../examples/fixtures.js";

function tokenize(parts: Uint8Array[]) {
  const tokens: Token[] = [];
  const core = new Tokenizer(row => tokens.push(row));
  for (const item of parts) {
    core.feed(item);
  }
  return { tokens, bytes: core.finish() };
}

test("tag snapshots preserve escaped values and actual byte ranges under every two-way partition", () => {
  const text = Buffer.from("<capture id='esc' label=\"译 &amp; &quot;\">月海 &#x1F319;</capture>\n");
  const base = tokenize([text]);
  assert.deepEqual(base.tokens.map(x => x.type), ["open", "text", "close", "text"]);
  const [opener, inner, closer] = base.tokens;
  assert.equal(opener.type, "open");
  if (opener.type === "open") {
    assert.deepEqual(opener.attrs, { id: "esc", label: '译 & "' });
    assert.deepEqual([opener.from, opener.to], [0, text.indexOf(62) + 1]);
    assert.equal(opener.empty, false);
  }
  assert.equal(inner.type === "text" && inner.value, "月海 🌙");
  assert.equal(closer.type === "close" && closer.name, "capture");
  assert.equal(base.bytes, text.length);
  for (let at = 0; at <= text.length; at++) {
    assert.deepEqual(tokenize([text.subarray(0, at), Buffer.alloc(0), text.subarray(at)]), base);
  }
});

test("entity decoder validates decimal, hex, terminators and accepted controls", () => {
  assert.equal(unescapeXml("&lt;&gt;&apos;&amp;&quot;&#32;&#x1F319;&#10;"), "<>'&\" 🌙\n");
  assert.equal(unescapeXml("  literal Ω"), "  literal Ω");
  for (const raw of ["&", "&bogus;", "&#0;", "&#55296;", "&#xFFFF;", "&#x110000;", "&#xZ;", "\u0001", "&#31;",
    "&thisisaverylongentity;"]) {
    assert.throws(() => unescapeXml(raw), RangeError);
  }
  assert.equal(unescapeXml("&#9;&#13;"), "\t\r");
});

test("text, quote and terminator boundaries remain distinct", () => {
  const mixed = Buffer.from("<record field='>'/>\n<a label='x>y'>月</a>tail");
  for (const n of [1, 2, 4, 8, 19, 512]) {
    const stream = tokenize(fragments(mixed, n));
    assert.deepEqual(stream, tokenize([mixed]));
    assert.equal(stream.tokens[0].type, "open");
    const x = stream.tokens[0];
    const intro = stream.tokens[2];
    assert.ok(x.type === "open" && x.empty && x.attrs.field === ">");
    assert.ok(intro.type === "open" && !intro.empty && intro.attrs.label === "x>y");
  }
});

test("non-XML declarations and duplicate attributes yield exact physical diagnostics", () => {
  const data = Buffer.from("<!THING><events one='a' one='b'/></weird *><okay valid='yes'/>");
  const result = tokenize(fragments(data, 1));
  assert.deepEqual(result.tokens.slice(0, 3).map(row => row.type), ["fault", "fault", "fault"]);
  assert.deepEqual(result.tokens.flatMap(row => row.type === "fault" ? [row.reason] : []),
    ["unknown markup declaration", "unexpected or repeated attribute", "invalid closing tag"]);
  assert.equal(result.tokens[3].type, "open");
  assert.equal(result.tokens[0].to, 8);
  assert.equal(result.tokens[3].from, data.indexOf(Buffer.from("<okay")));
});

test("exceptionally long tags are rejected and following independent tags still tokenize", () => {
  const large = Buffer.from("<row note='" + "a".repeat(limits.tag + 10) + "'/><next/>");
  const result = tokenize(fragments(large, 1));
  assert.deepEqual(result, tokenize([large]));
  assert.equal(result.tokens[0].type === "fault" && result.tokens[0].reason, "tag range exceeds limit");
  const next = result.tokens.find(token => token.type === "open");
  assert.ok(next);
  assert.equal(next.name, "next");
  assert.equal(next.from, large.length - 7);
});

test("long text and incomplete markup fail independently", () => {
  const long = Buffer.from("z".repeat(limits.text + 1) + "<next");
  const result = tokenize(fragments(long, 23));
  assert.deepEqual(result, tokenize([long]));
  assert.deepEqual(result.tokens.map(row => row.type === "fault" ? row.reason : row.type),
    ["text range exceeds limit", "unfinished tag"]);
  assert.equal(result.tokens[1].from, limits.text + 1);
  assert.equal(result.tokens[1].to, long.length);
});

test("malformed UTF-8 cannot produce a replacement label or consume next record", () => {
  const fixture = project();
  const corrupted = Buffer.concat([Buffer.from("<log><capture id='bad'>"), Buffer.from([0xc3, 0x28]),
    Buffer.from("</capture>" + serializeEvidence(fixture.sky) + "</log>")]);
  const result = readLog("source", fragments(corrupted, 1));
  assert.deepEqual(result, readLog("source", [corrupted]));
  assert.equal(result.rejected, 1);
  assert.equal(result.entries.length, 1);
  assert.deepEqual(result.entries[0].record, fixture.sky);
  assert.equal(result.entries[0].witnesses[0].ordinal, 2);
});

test("a cut in the middle of a field does not become eligible when the file stops", () => {
  const { capture, sky } = project();
  const raw = full([capture, sky]);
  const before = readLog("one", [raw]);
  const at = raw.indexOf(Buffer.from("<weather"));
  const end = raw.indexOf(62, at);
  for (let pos = at + 1; pos < end; pos++) {
    const sample = raw.subarray(0, pos);
    const result = readLog("one", fragments(sample, 1));
    assert.deepEqual(result, readLog("one", [sample]));
    assert.deepEqual(result.entries, before.entries.slice(0, 1));
    assert.deepEqual(result.issues.map(row => row.reason), ["unfinished tag", "log enclosure incomplete"]);
  }
});

test("unknown, interrupted and out-of-log records leave actual new records readable", () => {
  const { sky, capture } = project();
  const encoded = Buffer.from(serializeEvidence(sky) + "<log><irrelevant id='none'/><broken id='part'>"
    + serializeEvidence(capture) + "</log>" + serializeEvidence(sky));
  const loaded = readLog("station", fragments(encoded, 3));
  assert.deepEqual(loaded.entries.map(row => row.record.id), [capture.id]);
  assert.deepEqual(loaded.issues.map(row => row.reason),
    ["record outside the log", "unknown observation record", "record interrupted by another opener", "record outside the log"]);
  assert.equal(loaded.entries[0].witnesses[0].ordinal, 3);
});

test("log caps retain accurate rejected count and do not extend beyond completed limit", () => {
  const raw = Buffer.from("<log>" + "<unknown id='a'/>".repeat(limits.elements + 2) + "</log>");
  const data = readLog("station", fragments(raw, 19));
  assert.deepEqual(data.entries, []);
  assert.equal(data.rejected, limits.elements + 1);
  assert.equal(data.issues.length, limits.faults);
  const state = sourceStatus(archive([data]), 2);
  assert.equal(state.totalFaults, limits.elements + 1);
  assert.equal(state.faults.length, 2);
  assert.equal(state.omitted, limits.elements - 1);
});

test("source is sealed once and record types enforce exact public fields", () => {
  const f = project();
  const doc = new DocumentStream("field");
  doc.feed(full([f.capture]));
  assert.equal(doc.finish().entries[0].record.kind, "capture");
  assert.throws(() => doc.finish(), /already finished/);
  assert.throws(() => doc.feed(Buffer.alloc(0)), /already finished/);
  assert.throws(() => new DocumentStream("CAP"), /invalid record identifier/);
  assert.throws(() => parseEvidence("capture", { id: "bad" }, "x"), /unknown fields/);
  const xml = serializeEvidence(f.capture);
  assert.match(xml, /&amp;/);
  assert.equal(fingerprint(f.capture), hash(xml));
});
