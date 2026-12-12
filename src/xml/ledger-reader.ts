import { code, fingerprint, parseEvidence, type Evidence, type SignedItem } from "../observations/schema.js";
import { limits, Tokenizer, type Opening, type Token } from "./tokenizer.js";

interface DocumentRead {
  source: string;
  bytes: number;
  entries: SignedItem[];
  issues: { from: number; to: number; reason: string }[];
  rejected: number;
}

export class DocumentStream {
  private readonly tokenizer: Tokenizer;
  private current: { tag: Opening; ordinal: number; text: string; bad: boolean } | null = null;
  private rootSeen = false;
  private rootClosed = false;
  private ordinal = 0;
  private entries: SignedItem[] = [];
  private issues: DocumentRead["issues"] = [];
  private rejected = 0;

  constructor(private readonly source: string) {
    code(source);
    this.tokenizer = new Tokenizer(token => this.handle(token));
  }

  private note(token: { from: number; to: number }, message: string) {
    this.rejected++;
    if (this.issues.length < limits.faults) {
      this.issues.push({ from: token.from, to: token.to, reason: message });
    }
  }

  private dispatch(tag: Opening, end: number, body: string, ordinal: number) {
    if (ordinal > limits.elements) {
      return;
    }
    let record: Evidence;
    try {
      record = parseEvidence(tag.name, tag.attrs, body);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      this.note({ from: tag.from, to: end }, error.message);
      return;
    }
    this.entries.push({ record, witnesses: [{ origin: this.source, ordinal, from: tag.from, to: end, canonical: fingerprint(record) }] });
  }

  private accept(tag: Opening) {
    if (tag.name === "log") {
      if (this.rootSeen || this.rootClosed || tag.empty || Object.keys(tag.attrs).length !== 0) {
        this.note(tag, "unexpected log opener");
        if (this.current) {
          this.current.bad = true;
        }
      } else {
        this.rootSeen = true;
      }
      return;
    }
    if (!this.rootSeen || this.rootClosed) {
      this.note(tag, "record outside the log");
      return;
    }
    if (this.current) {
      this.note({ from: this.current.tag.from, to: tag.from }, "record interrupted by another opener");
      this.current = null;
    }
    this.ordinal++;
    if (this.ordinal === limits.elements + 1) {
      this.note(tag, "record limit reached");
    }
    if (tag.empty) {
      this.dispatch(tag, tag.to, "", this.ordinal);
    } else {
      this.current = { tag, ordinal: this.ordinal, text: "", bad: false };
    }
  }

  private handle(token: Token) {
    if (token.type === "fault") {
      this.note(token, token.reason);
      if (this.current) {
        this.current.bad = true;
      }
      return;
    }
    if (token.type === "text") {
      if (this.current) {
        this.current.text += token.value;
      } else if (/\S/u.test(token.value)) {
        this.note(token, "text outside record");
      }
      return;
    }
    if (token.type === "open") {
      this.accept(token);
      return;
    }
    if (this.current && this.current.tag.name === token.name) {
      if (!this.current.bad) {
        this.dispatch(this.current.tag, token.to, this.current.text, this.current.ordinal);
      }
      this.current = null;
    } else if (token.name === "log" && this.rootSeen && !this.rootClosed) {
      this.rootClosed = true;
      if (this.current) {
        this.note({ from: this.current.tag.from, to: token.from }, "record open at end of log");
        this.current = null;
      }
    } else {
      this.note(token, "mismatched record close");
      if (this.current) {
        this.current.bad = true;
      }
    }
  }

  feed(data: Uint8Array) {
    this.tokenizer.feed(data);
  }

  finish(): DocumentRead {
    const bytes = this.tokenizer.finish();
    if (this.current) {
      this.note({ from: this.current.tag.from, to: bytes }, "incomplete record");
      this.current = null;
    }
    if (!this.rootSeen || !this.rootClosed) {
      this.note({ from: bytes, to: bytes }, "log enclosure incomplete");
    }
    return { source: this.source, bytes, entries: this.entries, issues: this.issues, rejected: this.rejected };
  }
}

export function readLog(source: string, parts: Iterable<Uint8Array>) {
  const read = new DocumentStream(source);
  for (const part of parts) {
    read.feed(part);
  }
  return read.finish();
}

export type ParsedLog = ReturnType<typeof readLog>;
