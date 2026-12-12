import { createHash } from "node:crypto";

export const limits = {
  stream: 12 * 1024 * 1024,
  collection: 24 * 1024 * 1024,
  tag: 3072,
  text: 12288,
  elements: 8192,
  faults: 512,
} as const;

export const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

export interface Opening {
  type: "open";
  name: string;
  attrs: Record<string, string>;
  empty: boolean;
  from: number;
  to: number;
}
export type Token = Opening
  | { type: "close"; name: string; from: number; to: number }
  | { type: "text"; value: string; from: number; to: number }
  | { type: "fault"; reason: string; from: number; to: number };

function utf8(bytes: Buffer) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

const entities = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["apos", "'"], ["quot", '"']]);

function codepoint(decoded: number) {
  if (!Number.isInteger(decoded) || decoded < 32 && decoded !== 9 && decoded !== 10 && decoded !== 13
      || decoded > 0x10ffff || (decoded >= 0xd800 && decoded <= 0xdfff) || decoded === 0xfffe || decoded === 0xffff) {
    throw new RangeError("invalid entity value");
  }
  return String.fromCodePoint(decoded);
}

export function unescapeXml(value: string) {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)) {
    throw new RangeError("unsupported control character");
  }
  let at = 0;
  const parts = [];
  while (at < value.length) {
    const amp = value.indexOf("&", at);
    if (amp === -1) {
      parts.push(value.slice(at));
      break;
    }
    parts.push(value.slice(at, amp));
    const end = value.indexOf(";", amp + 1);
    if (end === -1 || end - amp > 12) {
      throw new RangeError("unterminated entity");
    }
    const key = value.slice(amp + 1, end);
    let entry = entities.get(key);
    if (entry === undefined) {
      if (/^#[0-9]{1,7}$/.test(key)) {
        entry = codepoint(Number(key.slice(1)));
      } else if (/^#x[0-9a-fA-F]{1,6}$/.test(key)) {
        entry = codepoint(Number.parseInt(key.slice(2), 16));
      } else {
        throw new RangeError("unknown entity");
      }
    }
    parts.push(entry);
    at = end + 1;
  }
  return parts.join("");
}

function parseTag(raw: Buffer, from: number, to: number): Token {
  const text = utf8(raw);
  if (text.startsWith("/")) {
    const closing = /^\/([a-z][a-z0-9-]{0,31})[ \t\r\n]*$/.exec(text);
    if (!closing) {
      throw new RangeError("invalid closing tag");
    }
    return { type: "close", name: closing[1], from, to };
  }
  const opening = /^([a-z][a-z0-9-]{0,31})(?=[ \t\r\n/]|$)/.exec(text);
  if (!opening) {
    throw new RangeError("unknown markup declaration");
  }
  let at = opening[0].length;
  const attrs: Record<string, string> = Object.create(null);
  const next = /[ \t\r\n]+([a-z][a-z0-9-]{0,31})[ \t\r\n]*=[ \t\r\n]*(["'])/y;
  for (;;) {
    const tail = text.slice(at);
    if (/^[ \t\r\n]*\/?$/.test(tail)) {
      return { type: "open", name: opening[1], attrs: { ...attrs }, empty: tail.endsWith("/"), from, to };
    }
    next.lastIndex = at;
    const attribute = next.exec(text);
    if (!attribute || Object.hasOwn(attrs, attribute[1]) || Object.keys(attrs).length >= 24) {
      throw new RangeError("unexpected or repeated attribute");
    }
    const end = text.indexOf(attribute[2], next.lastIndex);
    if (end === -1 || end - next.lastIndex > 512) {
      throw new RangeError("invalid attribute length");
    }
    const value = text.slice(next.lastIndex, end);
    if (value.includes("<")) {
      throw new RangeError("unexpected attribute markup");
    }
    attrs[attribute[1]] = unescapeXml(value);
    at = end + 1;
  }
}

export class Tokenizer {
  private readonly carry = Buffer.alloc(limits.text);
  private used = 0;
  private from = 0;
  private at = 0;
  private quote = 0;
  private stage: "text" | "tag" | "discard-text" | "discard-tag" = "text";
  private finished = false;
  private exceeded = false;

  constructor(private readonly yieldToken: (token: Token) => void) {}

  private fault(reason: string, from: number, to: number) {
    this.yieldToken({ type: "fault", reason, from, to });
  }

  private value(to: number, tag: boolean) {
    const from = this.from;
    const raw = this.carry.subarray(0, this.used);
    this.used = 0;
    try {
      if (tag) {
        this.yieldToken(parseTag(raw, from, to));
      } else if (raw.length) {
        this.yieldToken({ type: "text", value: unescapeXml(utf8(raw)), from, to });
      }
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof TypeError)) {
        throw error;
      }
      this.fault(error.message, from, to);
    }
  }

  private beginTag() {
    this.stage = "tag";
    this.from = this.at;
    this.used = 0;
    this.quote = 0;
  }

  private ground() {
    this.stage = "text";
    this.from = this.at + 1;
    this.used = 0;
    this.quote = 0;
  }

  feed(chunk: Uint8Array) {
    if (this.finished) {
      throw new Error("source already finished");
    }
    for (const byte of chunk) {
      if (this.at >= limits.stream) {
        if (!this.exceeded) {
          this.fault("source byte ceiling reached", this.at, this.at);
          this.exceeded = true;
        }
        return;
      }
      if (this.stage === "text" || this.stage === "discard-text") {
        if (byte === 60) {
          if (this.stage === "text") {
            this.value(this.at, false);
          }
          this.beginTag();
        } else if (this.stage === "text") {
          if (this.used === limits.text) {
            this.fault("text range exceeds limit", this.from, this.at + 1);
            this.stage = "discard-text";
          } else {
            this.carry[this.used++] = byte;
          }
        }
      } else if (this.stage === "discard-tag") {
        if (byte === 60) {
          this.beginTag();
        } else if (byte === 62) {
          this.ground();
        }
      } else if (byte === 60) {
        this.fault("new tag before prior tag ended", this.from, this.at);
        this.beginTag();
      } else if (byte === 62 && !this.quote) {
        this.value(this.at + 1, true);
        this.ground();
      } else if (this.used === limits.tag) {
        this.fault("tag range exceeds limit", this.from, this.at + 1);
        this.stage = "discard-tag";
        this.used = 0;
      } else {
        if (byte === 34 || byte === 39) {
          if (!this.quote || this.quote === byte) {
            this.quote = this.quote ? 0 : byte;
          }
        }
        this.carry[this.used++] = byte;
      }
      this.at++;
    }
  }

  finish() {
    if (this.finished) {
      throw new Error("source already finished");
    }
    this.finished = true;
    if (!this.exceeded && this.stage === "tag") {
      this.fault("unfinished tag", this.from, this.at);
    } else if (!this.exceeded && this.stage === "text") {
      this.value(this.at, false);
    }
    return this.at;
  }

  /** Absolute byte position reached so far. */
  position() {
    return this.at;
  }

  /**
   * Start of the tag currently being assembled, when the stream stopped in a
   * tag (or tag-discard) stage. Lets a resume rewind to an unfinished opener.
   */
  pendingTagFrom() {
    return (this.stage === "tag" || this.stage === "discard-tag") ? this.from : null;
  }

  /**
   * Reset the parser to the text stage with an empty carry at a given global
   * position. Used when an in-flight record is re-sent from its opener: all
   * partial tag/text state from the broken head is discarded while the
   * surrounding document state (root flags, ordinal) is retained by the
   * document reader.
   */
  resetToText(at: number) {
    this.stage = "text";
    this.used = 0;
    this.from = at;
    this.at = at;
    this.quote = 0;
  }

  /** Internal parser position captured at a confirmed token boundary. */
  checkpoint(): TokenizerCheckpoint {
    return {
      carry: Buffer.from(this.carry.subarray(0, this.used)),
      used: this.used,
      from: this.from,
      at: this.at,
      quote: this.quote,
      stage: this.stage,
      finished: this.finished,
      exceeded: this.exceeded,
    };
  }

  /**
   * Rewind the parser to a checkpoint taken while reading the interrupted
   * head. Feeding bytes after the verified overlap then continues exactly as
   * if the original bytes had arrived without a break.
   */
  restore(saved: TokenizerCheckpoint) {
    saved.carry.copy(this.carry, 0);
    this.used = saved.used;
    this.from = saved.from;
    this.at = saved.at;
    this.quote = saved.quote;
    this.stage = saved.stage;
    this.finished = saved.finished;
    this.exceeded = saved.exceeded;
  }
}

export interface TokenizerCheckpoint {
  carry: Buffer;
  used: number;
  from: number;
  at: number;
  quote: number;
  stage: "text" | "tag" | "discard-text" | "discard-tag";
  finished: boolean;
  exceeded: boolean;
}
