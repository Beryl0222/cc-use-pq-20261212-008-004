import { hash } from "../xml/tokenizer.js";

export type TableName = "session" | "capture" | "weather" | "audit" | "lecturer" | "reservation";

export interface Session {
  kind: "session";
  id: string;
  classId: string;
  telescope: string;
  starts: number;
  until: number;
  region: string;
  limit: number;
}

export interface Capture {
  kind: "capture";
  id: string;
  session: string;
  from: number;
  to: number;
  label: string;
  signal: number;
  imageDigest: string;
}

export interface Weather {
  kind: "weather";
  id: string;
  telescope: string;
  from: number;
  to: number;
  clarity: number;
  calibrator: string;
}

export interface Audit {
  kind: "audit";
  id: string;
  target: string;
  observer: string;
  at: number;
  outcome: "accepted" | "rejected";
  snapshot: string;
}

export interface Lecturer {
  kind: "lecturer";
  id: string;
  educator: string;
  classId: string;
  scope: "capture" | "session";
  from: number;
  to: number;
}

export interface Reservation {
  kind: "reservation";
  id: string;
  classId: string;
  learner: string;
  session: string;
  created: number;
  seats: number;
}

export type Evidence = Session | Capture | Weather | Audit | Lecturer | Reservation;
export type Original = { origin: string; ordinal: number; from: number; to: number; canonical: string };
export type SignedItem<T extends Evidence = Evidence> = { record: T; witnesses: Original[] };

export function code(value: unknown) {
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,35}$/.test(value)) {
    throw new RangeError("invalid record identifier");
  }
  return value;
}

export function count(value: unknown, lower: number, upper: number, label: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < lower || value > upper) {
    throw new RangeError("invalid " + label);
  }
  return value;
}

function numeric(value: unknown, label: string, lower: number, upper: number) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,8})$/.test(value)) {
    throw new RangeError("invalid " + label);
  }
  return count(Number(value), lower, upper, label);
}

export function digest(value: unknown) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new RangeError("invalid evidence digest");
  }
  return value;
}

function exact(row: Record<string, string>, keys: string[]) {
  if (Object.keys(row).length !== keys.length || !keys.every(k => Object.hasOwn(row, k))) {
    throw new RangeError("unknown fields for record");
  }
}

export function parseEvidence(kind: string, attrs: Record<string, string>, text: string): Evidence {
  const id = code(attrs.id);
  if (kind !== "capture" && text.trim().length) {
    throw new RangeError("unexpected record contents");
  }
  if (kind === "session") {
    exact(attrs, ["id", "class", "telescope", "starts", "until", "region", "limit"]);
    const starts = numeric(attrs.starts, "start time", 0, 1_000_000);
    return { kind, id, classId: code(attrs.class), telescope: code(attrs.telescope), starts,
      until: numeric(attrs.until, "end time", starts + 1, 1_000_000), region: code(attrs.region),
      limit: numeric(attrs.limit, "seat limit", 1, 100) };
  }
  if (kind === "capture") {
    exact(attrs, ["id", "session", "from", "to", "signal", "image"]);
    const from = numeric(attrs.from, "capture start", 0, 1_000_000);
    const label = text.trim().normalize("NFC");
    if (!label || Buffer.byteLength(label) > 160 || /[\n\r\t]/u.test(label)) {
      throw new RangeError("invalid capture label");
    }
    return { kind, id, session: code(attrs.session), from, to: numeric(attrs.to, "capture end", from + 1, 1_000_000),
      signal: numeric(attrs.signal, "signal score", 0, 100), imageDigest: digest(attrs.image), label };
  }
  if (kind === "weather") {
    exact(attrs, ["id", "telescope", "from", "to", "clarity", "calibrator"]);
    const from = numeric(attrs.from, "weather start", 0, 1_000_000);
    return { kind, id, telescope: code(attrs.telescope), from,
      to: numeric(attrs.to, "weather end", from + 1, 1_000_000),
      clarity: numeric(attrs.clarity, "clarity score", 0, 100), calibrator: code(attrs.calibrator) };
  }
  if (kind === "audit") {
    exact(attrs, ["id", "target", "observer", "at", "outcome", "snapshot"]);
    const outcome = attrs.outcome;
    if (outcome !== "accepted" && outcome !== "rejected") {
      throw new RangeError("unknown observation approval");
    }
    return { kind, id, target: code(attrs.target), observer: code(attrs.observer),
      at: numeric(attrs.at, "audit minute", 0, 1_000_000), outcome, snapshot: digest(attrs.snapshot) };
  }
  if (kind === "lecturer") {
    exact(attrs, ["id", "educator", "class", "scope", "from", "to"]);
    const from = numeric(attrs.from, "credential start", 0, 1_000_000);
    if (attrs.scope !== "capture" && attrs.scope !== "session") {
      throw new RangeError("unknown teaching authority");
    }
    return { kind, id, educator: code(attrs.educator), classId: code(attrs.class), scope: attrs.scope, from,
      to: numeric(attrs.to, "credential end", from + 1, 1_000_000) };
  }
  if (kind === "reservation") {
    exact(attrs, ["id", "class", "session", "learner", "created", "seats"]);
    return { kind, id, classId: code(attrs.class), session: code(attrs.session), learner: code(attrs.learner),
      created: numeric(attrs.created, "reservation minute", 0, 1_000_000), seats: numeric(attrs.seats, "reserved seats", 1, 12) };
  }
  throw new RangeError("unknown observation record");
}

const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;");
export function fingerprint(value: Evidence) {
  return hash(serializeEvidence(value));
}

export function serializeEvidence(row: Evidence): string {
  const values: Record<string, string | number> = { id: row.id };
  let body = "";
  if (row.kind === "session") {
    Object.assign(values, { class: row.classId, telescope: row.telescope, starts: row.starts, until: row.until,
      region: row.region, limit: row.limit });
  } else if (row.kind === "capture") {
    Object.assign(values, { session: row.session, from: row.from, to: row.to, signal: row.signal, image: row.imageDigest });
    body = escape(row.label.normalize("NFC"));
  } else if (row.kind === "weather") {
    Object.assign(values, { telescope: row.telescope, from: row.from, to: row.to,
      clarity: row.clarity, calibrator: row.calibrator });
  } else if (row.kind === "audit") {
    Object.assign(values, { target: row.target, observer: row.observer, at: row.at,
      outcome: row.outcome, snapshot: row.snapshot });
  } else if (row.kind === "lecturer") {
    Object.assign(values, { educator: row.educator, class: row.classId, scope: row.scope, from: row.from, to: row.to });
  } else {
    Object.assign(values, { class: row.classId, session: row.session, learner: row.learner, created: row.created, seats: row.seats });
  }
  const attrs = Object.keys(values).sort().map(key => " " + key + '="' + escape(String(values[key])) + '"').join("");
  return body ? "<" + row.kind + attrs + ">" + body + "</" + row.kind + ">" : "<" + row.kind + attrs + "/>";
}
