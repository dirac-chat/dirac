// A text with its colors, read as far as somebody looks at it, and kept: the
// same code shown again (a room opened again, a row scrolled back, a message
// drawn anew) takes nothing.

import './rarerLanguages';
import { isPlain } from './languages';
import { findLanguage, startOf } from './registry';
import { Kind, NEWLINE, Scanner } from './scanner';
import { surelyIn } from './surely';

/** A part that is drawn at once, short enough to take no time that one feels. */
export type Part = { from: number; to: number };
/** Whole lines, drawn as a block of their own; several parts when a line is very long. */
export type Block = { from: number; to: number; lines: number; parts: Part[] };

const BLOCK_LINES = 24;
const PART_LENGTH = 2000;
/** How far one call reads on beyond what was read; farther is left to idle time. */
const READ_AT_ONCE = 48_000;

const isLowSurrogate = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** Splits a text into blocks of lines. The blocks together are the text, unchanged. */
export const splitCode = (code: string): Block[] => {
  const blocks: Block[] = [];
  let from = 0;
  let to = 0;
  let lines = 0;
  const close = () => {
    if (to === from) return;
    const parts: Part[] = [];
    let at = from;
    while (to - at > PART_LENGTH * 1.5) {
      let end = at + PART_LENGTH;
      if (isLowSurrogate(code.charCodeAt(end))) end += 1;
      parts.push({ from: at, to: end });
      at = end;
    }
    parts.push({ from: at, to });
    blocks.push({ from, to, lines, parts });
    from = to;
    lines = 0;
  };
  while (to < code.length) {
    const eol = code.indexOf('\n', to);
    const next = eol < 0 ? code.length : eol + 1;
    if (lines > 0 && next - from > PART_LENGTH) close();
    to = next;
    lines += 1;
    if (lines === BLOCK_LINES) close();
  }
  close();
  return blocks;
};

export class ColoredCode {
  readonly blocks: Block[];

  /** What was drawn from it, kept by whoever draws. */
  readonly drawn = new Map<Part, unknown>();

  private readonly scanner?: Scanner;

  /** Where the last search for a token ended, as parts are mostly asked for in turn. */
  private lastToken = 0;

  constructor(readonly code: string, language: string | undefined) {
    this.blocks = splitCode(code);
    const known = language ? findLanguage(language) : undefined;
    if (known) {
      const { step, state } = startOf(known);
      this.scanner = new Scanner(code, step, state);
    }
  }

  /** Whether the text has colors at all. */
  get colorful(): boolean {
    return this.scanner !== undefined;
  }

  get read(): number {
    return this.scanner ? this.scanner.pos : this.code.length;
  }

  /** Reads some of what is left; false once all is read. */
  readSome(length = 16_000): boolean {
    if (!this.scanner || this.scanner.done) return false;
    this.scanner.readTo(this.scanner.pos + length);
    return !this.scanner.done;
  }

  /** Whether the colors up to here can be had at once. */
  within(to: number): boolean {
    return to - this.read <= READ_AT_ONCE;
  }

  /** Calls `each` for the tokens of a part, cut to it. */
  tokens({ from, to }: Part, each: (from: number, to: number, kind: Kind) => void): void {
    const { scanner } = this;
    if (!scanner) {
      each(from, to, Kind.Plain);
      return;
    }
    scanner.readTo(to);
    const { ends, kinds } = scanner;
    let at = this.lastToken;
    if (at >= ends.length || (at > 0 && ends[at - 1] > from)) {
      // The first token that ends after `from`.
      let low = 0;
      let high = ends.length - 1;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (ends[middle] > from) high = middle;
        else low = middle + 1;
      }
      at = low;
    }
    while (ends[at] <= from) at += 1;
    let start = from;
    while (start < to && at < ends.length) {
      const end = Math.min(ends[at], to);
      each(start, end, kinds[at]);
      start = end;
      if (ends[at] <= to) at += 1;
    }
    this.lastToken = Math.min(at, ends.length - 1);
  }
}

/** Kept texts, the ones used last at the end, by their total length. */
const KEPT_LENGTH = 500_000;
/** A longer text is kept only by the view that shows it. */
const KEPT_AT_MOST = 200_000;
const kept = new Map<string, ColoredCode>();
let keptLength = 0;

export const colorCode = (code: string, language?: string): ColoredCode => {
  // The name comes with the message: no more of it than a name has.
  const name = (language ?? '').slice(0, 40).toLowerCase();
  if (code.length > KEPT_AT_MOST) return new ColoredCode(code, name || surelyIn(code));
  const key = `${name}\n${code}`;
  let colored = kept.get(key);
  if (colored) kept.delete(key);
  else {
    colored = new ColoredCode(code, name || surelyIn(code));
    keptLength += key.length;
  }
  kept.set(key, colored);
  while (keptLength > KEPT_LENGTH) {
    const [oldest] = kept.keys();
    if (oldest === undefined || oldest === key) break;
    kept.delete(oldest);
    keptLength -= oldest.length;
  }
  return colored;
};

/** Forgets every kept text, when an account leaves. */
export const forgetColoredCode = (): void => {
  kept.clear();
  keptLength = 0;
};

export const keptColoredCode = (): { entries: number; length: number } => ({
  entries: kept.size,
  length: keptLength,
});

/** The language as people know it, for a name written after the three backticks. */
export const languageTitle = (name: string): string | undefined =>
  isPlain(name.toLowerCase()) ? undefined : findLanguage(name)?.title;

/** The number of lines, without counting past `limit`. */
export const countLines = (code: string, limit = Infinity): number => {
  let lines = 1;
  for (let at = 0; at < code.length && lines < limit; at += 1) {
    if (code.charCodeAt(at) === NEWLINE) lines += 1;
  }
  return lines;
};

export { Kind };
