import { code, count, serializeEvidence, type Evidence } from "../observations/schema.js";
import { type Collection } from "../observations/archive.js";
import { parse, verify } from "./snapshot.js";
import { hash, limits } from "../xml/tokenizer.js";
import { readLog } from "../xml/ledger-reader.js";

export function studyPacket(collection: Collection, raw: unknown, maxBytes: number) {
  count(maxBytes, 1, limits.stream, "delivery byte limit");
  if (!verify(collection, raw).valid) {
    return { ready: false as const, reason: "certificate cannot be independently confirmed" };
  }
  const known = parse(raw);
  const wanted = new Set(known.witnesses.map(row => row.canonical));
  const records = Array.from(collection.values).filter(([, line]) => line.witnesses.some(ref => wanted.has(ref.canonical)))
    .sort(([a], [b]) => a.localeCompare(b, "en")).map(([, line]) => line.record);
  const xml = "<log>\n" + records.map(serializeEvidence).join("\n") + "\n</log>";
  const bytes = Buffer.byteLength(xml);
  if (bytes > maxBytes) {
    return { ready: false as const, reason: "delivery byte ceiling exceeded", required: bytes };
  }
  const parseBack = readLog("handoff", [Buffer.from(xml)]);
  const produced = new Set(parseBack.entries.flatMap(row => row.witnesses.map(ref => ref.canonical)));
  if (parseBack.rejected || produced.size !== wanted.size || Array.from(wanted).some(item => !produced.has(item))) {
    return { ready: false as const, reason: "failed to replay evidence exactly" };
  }
  return { ready: true as const, xml, bytes, digest: hash(xml), certificate: known.digest,
    intended: records.map(row => ({ id: row.id, kind: row.kind })), scope: known.session };
}

export function certifyPacket(xml: Buffer, input: unknown) {
  const saved = parse(input);
  if (xml.length > limits.stream) {
    throw new RangeError("packet exceeds read ceiling");
  }
  const packet = readLog("handoff", [xml]);
  const needed = new Set(saved.witnesses.map(row => row.canonical));
  const seen = new Set<string>();
  const unexpected: { id: string; kind: Evidence["kind"] }[] = [];
  for (const item of packet.entries) {
    const fingerprint = item.witnesses[0].canonical;
    if (seen.has(fingerprint) || !needed.has(fingerprint)) {
      unexpected.push({ id: code(item.record.id), kind: item.record.kind });
    }
    seen.add(fingerprint);
  }
  const missing = Array.from(needed).filter(x => !seen.has(x));
  return { valid: !missing.length && !unexpected.length && !packet.rejected,
    rejected: packet.rejected, unexpected, missing, received: packet.entries.length, session: saved.session };
}
