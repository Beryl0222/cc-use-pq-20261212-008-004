import { createHash } from "node:crypto";
import { code } from "../observations/schema.js";
import { archive, type Collection } from "../observations/archive.js";
import { limits } from "../xml/tokenizer.js";
import { DocumentStream, type ParsedLog } from "../xml/ledger-reader.js";
import { readSegment, scanFile, readWorkspaceLogs } from "./read-files.js";

export interface ResumptionMarker {
  station: string;
  headPath: string;
  continuationPath: string;
}

export interface ProbeResult {
  station: string;
  headBytes: number;
  continuationBytes: number;
  resumeAt: number;
  unexplained: { from: number; to: number };
  headFaults: { from: number; to: number; reason: string }[];
}

export interface ResumptionMatch extends ProbeResult {
  status: "anchored";
  overlapBytes: number;
  headDigest: string;
  continuationDigest: string;
}

export interface ResumptionMismatch extends ProbeResult {
  status: "material-mismatch";
  overlapBytes: number;
  firstDifference: number;
  expectedDigest: string;
  actualDigest: string;
}

const blockSize = 65536;
const probeFaultLimit = 20;

/**
 * Probe the interrupted head without promoting any fragment to an
 * observation. The recovery boundary is the start of the still in-flight
 * record's opener (or the stream end when nothing is in flight); every byte
 * after it is raw material the head could not itself account for.
 */
async function probeHead(station: string, headPath: string, continuationBytes: number): Promise<ProbeResult> {
  code(station);
  const headBytes = await scanFile(headPath, limits.stream, () => {}, blockSize);
  const probe = new DocumentStream(station);
  await scanFile(headPath, limits.stream, chunk => probe.feed(chunk), blockSize);
  // Capture the in-flight opener before finish() clears it.
  const boundary = probe.recoveryBoundary();
  const finished = probe.finish();
  const resumeAt = Math.min(boundary, headBytes);
  const headFaults = finished.issues.slice(0, probeFaultLimit);
  return { station, headBytes, continuationBytes, resumeAt,
    unexplained: { from: resumeAt, to: headBytes }, headFaults };
}

/**
 * Confirm the continuation really restarts at the receiver's true stop point.
 * The head's unexplained tail [resumeAt, headBytes) must equal the
 * continuation's prefix [0, overlap); both windows are streamed and hashed.
 * On digest mismatch a second bounded block pass localizes the first
 * differing global byte.
 */
async function anchor(marker: ResumptionMarker): Promise<ResumptionMatch | ResumptionMismatch> {
  const continuationBytes = await scanFile(marker.continuationPath, limits.stream, () => {}, blockSize);
  const probe = await probeHead(marker.station, marker.headPath, continuationBytes);
  const overlap = probe.headBytes - probe.resumeAt;
  // A clean boundary (nothing in flight, head ends on a complete token) needs
  // no overlapping proof: the continuation simply appends at the stop.
  if (overlap === 0) {
    return { ...probe, status: "anchored", overlapBytes: 0,
      headDigest: "", continuationDigest: "" };
  }
  if (continuationBytes < overlap) {
    return { ...probe, status: "material-mismatch", overlapBytes: continuationBytes,
      firstDifference: probe.resumeAt, expectedDigest: "", actualDigest: "" };
  }
  // Head window and continuation window describe the same global byte range.
  const headWindow = { from: probe.resumeAt, to: probe.headBytes };
  const tailWindow = { from: 0, to: overlap };
  const headHash = createHash("sha256");
  const nextHash = createHash("sha256");
  await readSegment(marker.headPath, headWindow.from, headWindow.to, chunk => headHash.update(chunk), blockSize);
  await readSegment(marker.continuationPath, tailWindow.from, tailWindow.to, chunk => nextHash.update(chunk), blockSize);
  const expectedDigest = headHash.digest("hex");
  const actualDigest = nextHash.digest("hex");
  if (expectedDigest === actualDigest) {
    return { ...probe, status: "anchored", overlapBytes: overlap, headDigest: expectedDigest,
      continuationDigest: actualDigest };
  }
  let firstDifference = -1;
  outer: for (let start = 0; start < overlap; start += blockSize) {
    const length = Math.min(blockSize, overlap - start);
    const expected = Buffer.alloc(length);
    const actual = Buffer.alloc(length);
    let filled = 0;
    await readSegment(marker.headPath, headWindow.from + start, headWindow.from + start + length,
      part => { part.copy(expected, filled); filled += part.length; }, blockSize);
    filled = 0;
    await readSegment(marker.continuationPath, tailWindow.from + start, tailWindow.from + start + length,
      part => { part.copy(actual, filled); filled += part.length; }, blockSize);
    for (let i = 0; i < expected.length; i++) {
      if (expected[i] !== actual[i]) {
        firstDifference = probe.resumeAt + start + i;
        break outer;
      }
    }
  }
  return { ...probe, status: "material-mismatch", overlapBytes: overlap, firstDifference,
    expectedDigest, actualDigest };
}

export interface ReanchoredLog {
  status: "anchored";
  marker: ResumptionMatch;
  log: ParsedLog;
  recovered: { ordinal: number; from: number; to: number; straddlesStop: boolean }[];
  appended: { ordinal: number; from: number; to: number }[];
  unexplained: { from: number; to: number };
}

/**
 * Read the head once, remembering the parser state at the recovery boundary.
 * After the overlap has been verified, rewind to that state and feed only the
 * genuinely new continuation bytes. Positions remain global (continuation
 * byte j is parsed with absolute position resumeAt + j), identical to a
 * continuous read, and the re-sent fragment is consumed exactly once.
 */
export async function resumeStation(marker: ResumptionMarker): Promise<ReanchoredLog | ResumptionMismatch> {
  const anchored = await anchor(marker);
  if (anchored.status === "material-mismatch") {
    return anchored;
  }
  const stream = new DocumentStream(marker.station);
  // First pass up to the recovery boundary: only complete tokens land here,
  // so the captured checkpoint sits exactly at resumeAt. The broken head tail
  // is never fed to this stream; its failure mode is reported by the probe.
  if (anchored.resumeAt > 0) {
    await readSegment(marker.headPath, 0, anchored.resumeAt, chunk => stream.feed(chunk), blockSize);
  }
  assertPosition(stream.position(), anchored.resumeAt);
  const saved = stream.checkpoint();
  // Rewind to a clean text stage at the opener's global start and clear the
  // broken body. The continuation begins at that same opener, so feeding it
  // from position zero rebuilds the in-flight record once; every token lands
  // at the same global position as a continuous read.
  stream.restore(saved);
  stream.prepareResume(anchored.resumeAt);
  // The continuation's prefix is the verified overlap (the opener onward).
  // Feeding the whole continuation reproduces the in-flight record and then
  // appends genuinely new material, with the fragment consumed exactly once.
  await readSegment(marker.continuationPath, 0, anchored.continuationBytes,
    chunk => stream.feed(chunk), blockSize);
  // Global length of the reconstructed stream = head prefix + full
  // continuation (the overlap accounts for the head's broken tail).
  stream.declareTotalBytes(anchored.resumeAt + anchored.continuationBytes);
  const log = stream.finish();
  const stop = anchored.headBytes;
  const recovered: ReanchoredLog["recovered"] = [];
  const appended: ReanchoredLog["appended"] = [];
  for (const entry of log.entries) {
    const witness = entry.witnesses[0];
    if (witness.from < stop && witness.to > anchored.resumeAt) {
      recovered.push({ ordinal: witness.ordinal, from: witness.from, to: witness.to, straddlesStop: witness.to > stop });
    } else if (witness.from >= stop) {
      appended.push({ ordinal: witness.ordinal, from: witness.from, to: witness.to });
    }
  }
  return { status: "anchored", marker: anchored, log, recovered, appended,
    unexplained: anchored.unexplained };
}

function assertPosition(actual: number, expected: number) {
  if (actual !== expected) {
    throw new RangeError("resume boundary is not a safe token boundary");
  }
}

export interface ResumeReport {
  station: string;
  status: "anchored" | "material-mismatch";
  headBytes: number;
  continuationBytes: number;
  resumeAt: number;
  stop: number;
  overlapBytes: number;
  unexplained: { from: number; to: number };
  headFaults: ProbeResult["headFaults"];
  recovered: ReanchoredLog["recovered"];
  appended: ReanchoredLog["appended"];
  acceptedRecords: number;
  rejected: number;
  digest: { headTail: string; continuationPrefix: string };
  firstDifference: number | null;
  mismatch: ResumptionMismatch | null;
}

export function describeResume(result: ReanchoredLog | ResumptionMismatch): ResumeReport {
  if (result.status === "material-mismatch") {
    return {
      station: result.station, status: result.status, headBytes: result.headBytes,
      continuationBytes: result.continuationBytes, resumeAt: result.resumeAt, stop: result.headBytes,
      overlapBytes: result.overlapBytes, unexplained: result.unexplained, headFaults: result.headFaults,
      recovered: [], appended: [], acceptedRecords: 0, rejected: 0,
      digest: { headTail: result.expectedDigest, continuationPrefix: result.actualDigest },
      firstDifference: result.firstDifference, mismatch: result,
    };
  }
  return {
    station: result.marker.station, status: "anchored", headBytes: result.marker.headBytes,
    continuationBytes: result.marker.continuationBytes, resumeAt: result.marker.resumeAt,
    stop: result.marker.headBytes, overlapBytes: result.marker.overlapBytes,
    unexplained: result.unexplained, headFaults: result.marker.headFaults,
    recovered: result.recovered, appended: result.appended,
    acceptedRecords: result.log.entries.length, rejected: result.log.rejected,
    digest: { headTail: result.marker.headDigest, continuationPrefix: result.marker.continuationDigest },
    firstDifference: null, mismatch: null,
  };
}

export interface WorkspaceResume {
  report: ResumeReport;
  collection: Collection | null;
}

/**
 * Resume one interrupted station and combine it with the unaffected stations
 * through the normal archive. The resumed station must not also be supplied
 * among the companion files: its identity is held by the reanchored stream.
 */
export async function resumeWorkspace(marker: ResumptionMarker, companions: string[], chunk: number):
  Promise<WorkspaceResume | { report: ResumeReport; collection: null }> {
  const result = await resumeStation(marker);
  const report = describeResume(result);
  if (result.status === "material-mismatch") {
    return { report, collection: null };
  }
  const companionIds = companions.map(entry => {
    const split = entry.indexOf("=");
    if (split <= 0 || split + 1 === entry.length) {
      throw new RangeError("station source must be written id=path");
    }
    return code(entry.slice(0, split));
  });
  if (companionIds.includes(marker.station)) {
    throw new RangeError("station source supplied twice");
  }
  const others = await readWorkspaceLogs(companions, chunk);
  const collection = archive([result.log, ...others]);
  return { report, collection };
}

export interface HeldReceiptVerdict {
  valid: boolean;
  reason?: string;
  digest?: string;
  session?: string;
  witnesses?: number;
  missing?: unknown[];
  changed?: unknown[];
}

export interface ResumeCommandResult {
  resume: ResumeReport;
  heldReceipt: HeldReceiptVerdict | null;
  finalReceipt: import("./snapshot.js").Certificate | null;
}
