import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { count, code } from "../observations/schema.js";
import { limits } from "../xml/tokenizer.js";
import { DocumentStream, type ParsedLog } from "../xml/ledger-reader.js";
import { archive } from "../observations/archive.js";

export async function scanFile(path: string, cap: number, consume: (value: Buffer) => void, blockSize: number) {
  count(cap, 0, limits.collection, "read limit");
  count(blockSize, 1, 131072, "read size");
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const context = await handle.stat({ bigint: true });
    if (!context.isFile() || context.size > BigInt(cap)) {
      throw new RangeError("evidence file outside size or type limit");
    }
    const reader = Buffer.alloc(blockSize);
    const limit = Number(context.size);
    for (let pos = 0; pos < limit;) {
      const { bytesRead } = await handle.read(reader, 0, Math.min(blockSize, limit - pos), pos);
      if (!bytesRead) {
        throw new RangeError("evidence was truncated while reading");
      }
      consume(reader.subarray(0, bytesRead));
      pos += bytesRead;
    }
    const end = await handle.stat({ bigint: true });
    if (end.size !== context.size || end.mtimeNs !== context.mtimeNs || end.ctimeNs !== context.ctimeNs) {
      throw new RangeError("evidence changed while reading");
    }
    return limit;
  } finally {
    await handle.close();
  }
}

export async function readWorkspaceLogs(files: string[], size: number) {
  if (!files.length || files.length > 32) {
    throw new RangeError("supply one to thirty-two station sources");
  }
  const known = new Set();
  const logs: ParsedLog[] = [];
  let cap: number = limits.collection;
  for (const entry of files) {
    const split = entry.indexOf("=");
    if (split <= 0 || split + 1 === entry.length) {
      throw new RangeError("station source must be written id=path");
    }
    const name = code(entry.slice(0, split));
    if (known.has(name)) {
      throw new RangeError("station source supplied twice");
    }
    known.add(name);
    const input = new DocumentStream(name);
    cap -= await scanFile(entry.slice(split + 1), Math.min(cap, limits.stream), chunk => input.feed(chunk), size);
    logs.push(input.finish());
  }
  return logs;
}

export async function workspace(files: string[], size: number) {
  return archive(await readWorkspaceLogs(files, size));
}

export async function readSegment(path: string, start: number, end: number, consume: (value: Buffer) => void,
  blockSize: number): Promise<number> {
  count(start, 0, limits.stream - 1, "segment start");
  count(end, start + 1, limits.stream, "segment end");
  count(blockSize, 1, 131072, "read size");
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const context = await handle.stat({ bigint: true });
    if (!context.isFile()) {
      throw new RangeError("evidence file outside size or type limit");
    }
    let pos = start;
    while (pos < end) {
      const reader = Buffer.alloc(Math.min(blockSize, end - pos));
      const { bytesRead } = await handle.read(reader, 0, reader.length, pos);
      if (!bytesRead) {
        throw new RangeError("evidence was truncated while reading");
      }
      consume(reader.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return end - start;
  } finally {
    await handle.close();
  }
}

export async function loadBytes(path: string, cap: number) {
  const parts: Buffer[] = [];
  await scanFile(path, cap, chunk => parts.push(Buffer.from(chunk)), 65536);
  return Buffer.concat(parts);
}

export async function loadReceipt(path: string) {
  const bytes = await loadBytes(path, 8 * 1024 * 1024);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}
