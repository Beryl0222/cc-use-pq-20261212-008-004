import { code, count, digest, type Original } from "../observations/schema.js";
import { dedup, compareOrigin, type Collection } from "../observations/archive.js";
import { assess } from "../lesson/review.js";
import { hash, limits } from "../xml/tokenizer.js";

interface Observation {
  id: string;
  label: string;
  from: number;
  to: number;
  evidence: Original[];
}
interface Report {
  session: string;
  region: string;
  classId: string;
  at: number;
  enrolment: number;
  material: Observation[];
  witnesses: Original[];
}
export interface Certificate extends Report {
  type: "teaching-observation/1";
  digest: string;
}

function seal(value: Report) {
  return hash(JSON.stringify(value));
}

export function issue(collection: Collection, session: string, at: number) {
  const result = assess(collection, session, at);
  if (result.status !== "ready") {
    return null;
  }
  const material = result.records.map(row => ({ id: row.id, label: row.label, from: row.from, to: row.to, evidence: row.witnesses }));
  const body = { session, region: result.region, classId: result.classId, at, enrolment: result.enrolled.enrolled,
    material, witnesses: result.evidence };
  return parse({ type: "teaching-observation/1", ...body, digest: seal(body) });
}

export function object(input: unknown, names: string[]) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new RangeError("expected certificate object");
  }
  const row = input as Record<string, unknown>;
  if (Object.keys(row).length !== names.length || !names.every(name => Object.hasOwn(row, name))) {
    throw new RangeError("certificate fields differ");
  }
  return row;
}

function readOrigins(data: unknown) {
  if (!Array.isArray(data) || !data.length || data.length > 12000) {
    throw new RangeError("invalid origin count");
  }
  const items: Original[] = [];
  for (const item of data) {
    const value = object(item, ["origin", "ordinal", "from", "to", "canonical"]);
    const from = count(value.from, 0, limits.stream - 1, "origin beginning");
    const ref = { origin: code(value.origin), ordinal: count(value.ordinal, 1, limits.elements, "origin ordinal"),
      from, to: count(value.to, from + 1, limits.stream, "origin end"), canonical: digest(value.canonical) };
    const prior = items.at(-1);
    if (prior && compareOrigin(prior, ref) >= 0) {
      throw new RangeError("origin references must be unique and ordered");
    }
    items.push(ref);
  }
  return items;
}

export function parse(input: unknown): Certificate {
  const row = object(input, ["type", "session", "region", "classId", "at", "enrolment", "material", "witnesses", "digest"]);
  if (row.type !== "teaching-observation/1" || !Array.isArray(row.material) || !row.material.length || row.material.length > 512) {
    throw new RangeError("unrecognized certificate format");
  }
  const at = count(row.at, 0, 1_000_000, "certificate cutoff");
  const global = readOrigins(row.witnesses);
  const materials = new Map(global.map(reference => [reference.origin + "/" + reference.ordinal, JSON.stringify(reference)]));
  let last = 0;
  const unique = new Set<string>();
  const observations = row.material.map(entry => {
    const v = object(entry, ["id", "label", "from", "to", "evidence"]);
    const id = code(v.id);
    const from = count(v.from, last, at, "start of recorded observation");
    const to = count(v.to, from + 1, at, "end of recorded observation");
    if (typeof v.label !== "string" || !v.label || Buffer.byteLength(v.label) > 160 || unique.has(id)) {
      throw new RangeError("invalid or repeated observation");
    }
    const evidence = readOrigins(v.evidence);
    if (evidence.some(ref => JSON.stringify(ref) !== materials.get(ref.origin + "/" + ref.ordinal))) {
      throw new RangeError("witness reference not in certificate");
    }
    unique.add(id);
    last = to;
    return { id, label: v.label, from, to, evidence };
  });
  const body = { session: code(row.session), region: code(row.region), classId: code(row.classId), at,
    enrolment: count(row.enrolment, 1, 100, "enrolment"), material: observations, witnesses: global };
  const saved = digest(row.digest);
  if (seal(body) !== saved) {
    throw new RangeError("certificate no longer agrees with its digest");
  }
  return { type: row.type, ...body, digest: saved };
}

export function verify(collection: Collection, raw: unknown) {
  let expected;
  try {
    expected = parse(raw);
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return { valid: false as const, reason: error.message };
  }
  const now = issue(collection, expected.session, expected.at);
  if (now?.digest === expected.digest) {
    return { valid: true as const };
  }
  return { valid: false as const, reason: now ? "snapshot witnesses have changed" : "review is no longer definitive" };
}

/**
 * Check a receipt held from before an interruption against the reanchored
 * collection. A receipt issued from the completed head stays valid when the
 * resumed stream reproduces the same witnesses at the same byte positions;
 * newly appended material cannot invalidate what was already reviewed.
 */
export function receiptAnchor(collection: Collection, raw: unknown) {
  let saved;
  try {
    saved = parse(raw);
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return { valid: false as const, reason: error.message };
  }
  const current = new Map<string, Original>();
  const all = [...collection.values.values(), ...Array.from(collection.conflicts.values()).flat()];
  for (const reference of dedup(all.flatMap(row => row.witnesses))) {
    current.set(reference.origin + "/" + reference.ordinal, reference);
  }
  const missing: Original[] = [];
  const changed: Original[] = [];
  for (const line of saved.witnesses) {
    const found = current.get(line.origin + "/" + line.ordinal);
    if (!found) {
      missing.push(line);
    } else if (JSON.stringify(found) !== JSON.stringify(line)) {
      changed.push(line);
    }
  }
  if (missing.length || changed.length) {
    return { valid: false as const, reason: "held receipt no longer matches the reanchored originals",
      missing, changed, digest: saved.digest };
  }
  return { valid: true as const, digest: saved.digest, session: saved.session,
    witnesses: saved.witnesses.length };
}

export function proofReport(input: Collection, raw: unknown, limit: number) {
  count(limit, 1, 200, "proof row limit");
  const saved = parse(raw);
  const current = new Map<string, Original>();
  const all = [...input.values.values(), ...Array.from(input.conflicts.values()).flat()];
  for (const reference of dedup(all.flatMap(row => row.witnesses))) {
    current.set(reference.origin + "/" + reference.ordinal, reference);
  }
  const totals = { present: 0, missing: 0, changed: 0 };
  const items = [];
  for (const line of saved.witnesses) {
    const found = current.get(line.origin + "/" + line.ordinal);
    const state = !found ? "missing" : JSON.stringify(found) === JSON.stringify(line) ? "present" : "changed";
    totals[state]++;
    if (items.length < limit) {
      items.push({ expected: line, found: found ?? null, state });
    }
  }
  return { session: saved.session, totals, omitted: saved.witnesses.length - items.length, items };
}
