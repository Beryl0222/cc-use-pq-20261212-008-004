import { createWriteStream } from "node:fs";
import { mkdtemp, rm, open } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { serializeEvidence, type Weather, type Session, type Capture,
  type Lecturer, type Reservation, type Audit, fingerprint } from "../src/observations/schema.js";
import { resumeStation, resumeWorkspace } from "../src/custody/resume.js";
import { scanFile } from "../src/custody/read-files.js";
import { archive } from "../src/observations/archive.js";
import { issue, verify } from "../src/custody/snapshot.js";
import { hash, limits } from "../src/xml/tokenizer.js";

const MiB = 1024 * 1024;
const stations = ["alpha", "bravo"];
// Two stations: each reconstructed logical stream sits just under the 12 MiB
// per-stream ceiling, jointly reaching the 24 MiB collection ceiling.
const perStationTarget = 12 * MiB - 2 * 1024; // 12,580,864 bytes each

function weather(i: number, telescope: string): Weather {
  // Padding records live well outside any teaching/capture window so they add
  // bulk without changing the review outcome for the qualified session.
  const base = 5000 + i * 2;
  return { kind: "weather", id: "w-" + telescope + "-" + i, telescope,
    from: base, to: base + 1, clarity: 80, calibrator: "meter-" + (i % 7) };
}

async function writeAll(path: string, chunks: Buffer[]) {
  const output = createWriteStream(path);
  for (const chunk of chunks) {
    if (!output.write(chunk)) {
      await once(output, "drain");
    }
  }
  output.end();
  await once(output, "close");
}

/** Stream a fixed-size log to disk without holding the whole buffer. */
async function buildStation(directory: string, station: string, targetBytes: number) {
  const telescope = "scope-" + station;
  const session: Session = { kind: "session", id: "session-" + station, classId: "class-a",
    telescope, starts: 100, until: 200, region: "north", limit: 50 };
  const reservation: Reservation = { kind: "reservation", id: "res-" + station, classId: "class-a",
    learner: "pupil-one", session: session.id, created: 90, seats: 4 };
  const capture: Capture = { kind: "capture", id: "cap-" + station, session: session.id,
    from: 110, to: 119, label: "field " + station + " 月 🌙", signal: 75, imageDigest: hash("img-" + station) };
  const sky: Weather = { kind: "weather", id: "sky-" + station, telescope, from: 100, to: 200,
    clarity: 85, calibrator: "meter-z" };
  const lecturer: Lecturer = { kind: "lecturer", id: "lec-" + station, educator: "tutor-one",
    classId: "class-a", scope: "capture", from: 100, to: 210 };
  const sessionLecturer: Lecturer = { kind: "lecturer", id: "lecs-" + station, educator: "tutor-two",
    classId: "class-a", scope: "session", from: 100, to: 210 };
  const audit: Audit = { kind: "audit", id: "aud-" + station, target: capture.id, observer: "tutor-one",
    at: 125, outcome: "accepted", snapshot: fingerprint(capture) };
  const sessionAudit: Audit = { kind: "audit", id: "auds-" + station, target: session.id, observer: "tutor-two",
    at: 205, outcome: "accepted", snapshot: fingerprint(session) };
  const head = [session, reservation, capture, sky, lecturer, sessionLecturer, audit, sessionAudit];

  const whole = join(directory, station + "-whole");
  const prefix = Buffer.from("<log>\n");
  const chunks: Buffer[] = [prefix];
  let written = prefix.length;
  for (const row of head) {
    const part = Buffer.from(serializeEvidence(row) + "\n");
    chunks.push(part);
    written += part.length;
  }
  // Bounded records stay well under the 8192 per-log element cap; the
  // remaining bulk is safe whitespace text between records.
  const paddingCount = 1500;
  for (let i = 0; i < paddingCount; i++) {
    const part = Buffer.from(serializeEvidence(weather(i, telescope)) + "\n");
    chunks.push(part);
    written += part.length;
  }
  const closing = Buffer.byteLength("</log>");
  const gap = targetBytes - written - closing;
  if (gap < 0) {
    throw new Error("fixture core already exceeds target");
  }
  // Stream the whitespace gap in bounded pieces rather than one giant string.
  const gapPiece = 64 * 1024;
  for (let left = gap; left > 0;) {
    const size = Math.min(gapPiece, left);
    chunks.push(Buffer.from("\n".repeat(size)));
    left -= size;
  }
  chunks.push(Buffer.from("</log>"));
  written += gap + closing;
  if (written !== targetBytes) {
    throw new Error("size mismatch " + written + " != " + targetBytes);
  }
  await writeAll(whole, chunks);
  return { whole, sessionId: session.id, paddingCount };
}

/** Locate and cut after the first byte of a multibyte label, streaming copies. */
async function splitAtMultibyte(whole: string, headPath: string, tailPath: string, resumeAt: number) {
  const handle = await open(whole, "r");
  try {
    const stat = await handle.stat();
    const size = stat.size;
    // Find the cut byte: first byte of the multibyte 月 in the capture label.
    let cut = -1;
    const probe = Buffer.alloc(64 * 1024);
    for (let pos = 0; pos < size && cut === -1;) {
      const { bytesRead } = await handle.read(probe, 0, probe.length, pos);
      if (!bytesRead) {
        break;
      }
      const hit = probe.subarray(0, bytesRead).indexOf(0xe6); // lead byte of 月
      if (hit !== -1) {
        cut = pos + hit + 1;
      }
      pos += bytesRead;
    }
    if (cut === -1) {
      throw new Error("multibyte marker missing");
    }
    await copyRange(handle, 0, cut, headPath);
    await copyRange(handle, resumeAt, size, tailPath);
    return { cut, continuationBytes: size - resumeAt };
  } finally {
    await handle.close();
  }
}

async function copyRange(source: Awaited<ReturnType<typeof open>>, from: number, to: number, destination: string) {
  const output = createWriteStream(destination);
  const reader = Buffer.alloc(64 * 1024);
  for (let pos = from; pos < to;) {
    const { bytesRead } = await source.read(reader, 0, Math.min(reader.length, to - pos), pos);
    if (!bytesRead) {
      throw new Error("truncated copy");
    }
    if (!output.write(reader.subarray(0, bytesRead))) {
      await once(output, "drain");
    }
    pos += bytesRead;
  }
  output.end();
  await once(output, "close");
}

async function main() {
  const directory = await mkdtemp(join(tmpdir(), "resume-scale-"));
  try {
    const stationReports: Record<string, unknown>[] = [];
    const receipts: { station: string; equal: boolean }[] = [];
    let totalPhysical = 0;
    const markers: { station: string; head: string; tail: string; whole: string }[] = [];

    for (const station of stations) {
      const built = await buildStation(directory, station, perStationTarget);
      const wholeBytes = await scanFile(built.whole, limits.stream, () => {}, 65536);
      totalPhysical += wholeBytes;
      // Resume boundary: opener of the first capture.
      const headPath = join(directory, station + "-head");
      const tailPath = join(directory, station + "-tail");
      const captureMarker = Buffer.from("<capture");
      const find = await indexOfBytes(built.whole, captureMarker);
      if (find === -1) {
        throw new Error("capture opener missing");
      }
      const split = await splitAtMultibyte(built.whole, headPath, tailPath, find);
      const streamed = split.cut + split.continuationBytes;
      if (streamed > limits.stream) {
        throw new Error("per-stream ceiling exceeded for " + station);
      }

      const resumed = await resumeStation({ station, headPath, continuationPath: tailPath });
      if (resumed.status !== "anchored") {
        throw new Error("station " + station + " failed to anchor: " + JSON.stringify(resumed));
      }
      const control = await readWholeLog(station, built.whole);
      if (JSON.stringify(resumed.log) !== JSON.stringify(control)) {
        throw new Error("reconstructed log differs from continuous read for " + station);
      }
      const controlCollection = archive([control]);
      const receipt = issue(controlCollection, built.sessionId, 220);
      if (!receipt) {
        throw new Error("control receipt not ready for " + station);
      }
      const verdict = verify(archive([resumed.log]), receipt);
      if (!verdict.valid) {
        throw new Error("receipt failed after resume for " + station);
      }
      receipts.push({ station, equal: true });
      stationReports.push({
        station, wholeBytes, headBytes: split.cut, continuationBytes: split.continuationBytes,
        resumeAt: find, recovered: resumed.recovered.length, appended: resumed.appended.length,
        records: resumed.log.entries.length, padding: built.paddingCount,
        replayEqualsContinuous: true, receiptDigest: receipt.digest,
      });
      markers.push({ station, head: headPath, tail: tailPath, whole: built.whole });
    }

    // Combined collection through the workspace path honors the 24 MiB budget.
    const [first, ...rest] = markers;
    const companions = rest.map(item => item.station + "=" + item.whole);
    const combined = await resumeWorkspace(
      { station: first.station, headPath: first.head, continuationPath: first.tail }, companions, 65536);
    if (!combined.collection) {
      throw new Error("combined workspace resume did not anchor");
    }
    const logicalBytes = combined.collection.sources.reduce((sum, row) => sum + row.bytes, 0);
    if (logicalBytes > limits.collection) {
      throw new Error("collection budget exceeded");
    }

    // On Linux resourceUsage().maxRSS is reported in kilobytes; normalize.
    const peakRss = process.resourceUsage().maxRSS * 1024;
    const summary = {
      ok: true,
      totalPhysicalInput: totalPhysical,
      totalLogicalBytes: logicalBytes,
      collectionCeiling: limits.collection,
      perStreamCeiling: limits.stream,
      peakRssBytes: peakRss,
      peakRssMiB: Math.round((peakRss / MiB) * 10) / 10,
      rssCeilingMiB: 128,
      rssWithinCeiling: peakRss <= 128 * MiB,
      inputWithinCeiling: totalPhysical <= limits.collection,
      stations: stationReports,
      receipts,
      combinedSources: combined.collection.sources.map(row => ({ id: row.id, bytes: row.bytes })),
    };
    if (!summary.rssWithinCeiling || !summary.inputWithinCeiling) {
      throw new Error("scale ceiling violated: " + JSON.stringify({
        peakRssMiB: summary.peakRssMiB, totalPhysicalInput: summary.totalPhysicalInput }));
    }
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function indexOfBytes(path: string, needle: Buffer) {
  const handle = await open(path, "r");
  try {
    const size = (await handle.stat()).size;
    const reader = Buffer.alloc(64 * 1024);
    for (let pos = 0; pos < size;) {
      const { bytesRead } = await handle.read(reader, 0, reader.length, pos);
      if (!bytesRead) {
        break;
      }
      const hit = reader.subarray(0, bytesRead).indexOf(needle);
      if (hit !== -1) {
        return pos + hit;
      }
      pos += bytesRead - needle.length + 1;
    }
    return -1;
  } finally {
    await handle.close();
  }
}

async function readWholeLog(source: string, path: string) {
  const { DocumentStream } = await import("../src/xml/ledger-reader.js");
  const stream = new DocumentStream(source);
  await scanFile(path, limits.stream, chunk => stream.feed(chunk), 65536);
  return stream.finish();
}

main().catch(error => {
  process.exitCode = 1;
  process.stderr.write((error instanceof Error ? error.stack : String(error)) + "\n");
});
