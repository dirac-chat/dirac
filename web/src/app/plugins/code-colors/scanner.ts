/* eslint-disable no-use-before-define */
// The core of the code coloring: one pass from left to right over the code,
// never back. A language is a `Step`, called again and again; each call reads
// one token at the position and moves past it, or opens or closes a `Frame`
// (a string with code inside, a script in a page). Rules for a step:
//
// - It looks ahead by a fixed number of characters only, or over a stretch
//   that it then consumes, or for something whose place it keeps (`find`).
//   So the time a text takes grows with its length and no faster.
// - It uses no regular expressions on the code.
//
// Whatever a step does, the scanner itself makes sure that it gets on.

export enum Kind {
  Plain,
  Comment,
  Keyword,
  String,
  Number,
  Function,
  Type,
  Constant,
  Variable,
  Property,
  Tag,
  Regex,
  Meta,
  Inserted,
  Deleted,
  Heading,
}

export type Frame = {
  step: Step;
  /** Where the frame ends at the latest: a script ends at its closing tag. */
  end: number;
  /** What the step keeps between its calls. */
  state: any;
};
export type Step = (s: Scanner, frame: Frame) => void;

export const TAB = 9;
export const NEWLINE = 10;
export const RETURN = 13;
export const SPACE = 32;
const BACKSLASH = 92;

const SPACES = 1;
const DIGIT = 2;
const LETTER = 4;
const classes = new Uint8Array(128);
[TAB, NEWLINE, 11, 12, RETURN, SPACE].forEach((c) => {
  classes[c] = SPACES;
});
for (let c = 48; c <= 57; c += 1) classes[c] = DIGIT;
for (let c = 65; c <= 90; c += 1) {
  classes[c] = LETTER;
  classes[c + 32] = LETTER;
}
classes[95] = LETTER;

export const isSpace = (c: number): boolean =>
  c < 128 ? classes[c] === SPACES : c === 0xa0 || c === 0xfeff;
export const isDigit = (c: number): boolean => c >= 48 && c <= 57;
/** A letter, `_`, or anything outside ASCII. What is past the end (NaN) is none. */
export const isLetter = (c: number): boolean =>
  c < 128 ? classes[c] === LETTER : c >= 128 && c !== 0xa0 && c !== 0xfeff;
export const isWord = (c: number): boolean =>
  c < 128 ? classes[c] > SPACES : c >= 128 && c !== 0xa0 && c !== 0xfeff;
export const isUpper = (c: number): boolean => c >= 65 && c <= 90;

/** Deeper than any code people write; what lies deeper stays in the frame it is in. */
const MAX_DEPTH = 256;
/** How many calls in a row may open and close frames without reading on. */
const MAX_IDLE = 6;

export class Scanner {
  pos = 0;

  /** Where the innermost frame ends. */
  end: number;

  /** Whether the last token was a value, so that `/` divides and `<` compares. */
  value = false;

  /** The end of each token, and its kind. Together they cover all that was read. */
  readonly ends: number[] = [];

  readonly kinds: Kind[] = [];

  private readonly frames: Frame[];

  /** For each text looked for: from where, and where it was (Infinity: nowhere). */
  private readonly found = new Map<string, { from: number; at: number }>();

  constructor(readonly code: string, step: Step, state?: any) {
    this.end = code.length;
    this.frames = [{ step, end: code.length, state }];
  }

  get done(): boolean {
    return this.pos >= this.code.length;
  }

  /** Reads on until `target`, or a little further. */
  readTo(target: number): void {
    const goal = Math.min(target, this.code.length);
    let idle = 0;
    while (this.pos < goal) {
      const { frames } = this;
      let frame = frames[frames.length - 1];
      while (frame.end <= this.pos && frames.length > 1) {
        this.pop();
        frame = frames[frames.length - 1];
      }
      const before = this.pos;
      frame.step(this, frame);
      if (this.pos > before) idle = 0;
      else {
        idle += 1;
        if (idle > MAX_IDLE) {
          this.take(1);
          idle = 0;
        }
      }
    }
  }

  /** The character `ahead` of the position, or NaN outside the code. */
  at(ahead = 0): number {
    return this.code.charCodeAt(this.pos + ahead);
  }

  /** Whether the code goes on with `text` at the position. */
  sees(text: string, ahead = 0): boolean {
    return this.code.startsWith(text, this.pos + ahead);
  }

  /** Reads `length` characters as one kind. */
  take(length: number, kind: Kind = Kind.Plain): void {
    this.takeTo(this.pos + length, kind);
  }

  /** Reads up to `to`, never past the frame. */
  takeTo(to: number, kind: Kind = Kind.Plain): void {
    let end = Math.min(to, this.end);
    if (end <= this.pos) return;
    // An emoji of two units stays in one piece.
    // eslint-disable-next-line no-bitwise
    if (end < this.end && (this.code.charCodeAt(end) & 0xfc00) === 0xdc00) end += 1;
    this.pos = end;
    const { ends, kinds } = this;
    const last = kinds.length - 1;
    if (last >= 0 && kinds[last] === kind) ends[last] = end;
    else {
      ends.push(end);
      kinds.push(kind);
    }
  }

  /** Reads spaces, and line breaks when asked to; says whether there were any. */
  spaces(lineBreaks = true): boolean {
    let to = this.pos;
    while (to < this.end) {
      const c = this.code.charCodeAt(to);
      if (!isSpace(c) || (c === NEWLINE && !lineBreaks)) break;
      to += 1;
    }
    if (to === this.pos) return false;
    // Spaces have no color of their own: they lengthen the token before.
    this.takeTo(to, this.kinds.length > 0 ? this.kinds[this.kinds.length - 1] : Kind.Plain);
    return true;
  }

  /** The end of the word at the position; `more` are characters it has beyond the usual. */
  wordEnd(more = '', from = this.pos): number {
    let to = from;
    while (to < this.end) {
      const c = this.code.charCodeAt(to);
      if (!isWord(c) && !(more !== '' && more.includes(this.code[to]))) break;
      to += 1;
    }
    return to;
  }

  /** The end of the line, without its line break. */
  lineEnd(from = this.pos): number {
    const at = this.find('\n', from);
    return at < 0 ? this.end : at;
  }

  /**
   * Where `text` comes next in the frame, or -1. The answer is kept for every
   * position up to it, so that asking again and again on the way costs nothing.
   */
  find(text: string, from = this.pos, limit = this.end): number {
    let known = this.found.get(text);
    if (!known || from < known.from || from > known.at) {
      const at = this.code.indexOf(text, from);
      known = { from, at: at < 0 ? Infinity : at };
      this.found.set(text, known);
    }
    return known.at + text.length <= limit ? known.at : -1;
  }

  /** Whether only spaces stand before the position on its line. */
  startsLine(): boolean {
    let at = this.pos - 1;
    while (at >= 0) {
      const c = this.code.charCodeAt(at);
      if (c === NEWLINE) return true;
      if (!isSpace(c)) return false;
      at -= 1;
    }
    return true;
  }

  /** Reads what stands between `open` and `close`, both included. */
  between(open: string, close: string, kind: Kind, nested = false): void {
    if (!nested) {
      const at = this.find(close, this.pos + open.length);
      this.takeTo(at < 0 ? this.end : at + close.length, kind);
      return;
    }
    let depth = 1;
    let to = this.pos + open.length;
    while (to < this.end && depth > 0) {
      if (this.code.startsWith(close, to)) {
        depth -= 1;
        to += close.length;
      } else if (this.code.startsWith(open, to)) {
        depth += 1;
        to += open.length;
      } else to += 1;
    }
    this.takeTo(to, kind);
  }

  /** Reads a quoted text; one that may not go over lines ends with its line at the latest. */
  quoted(
    open: number,
    close: string,
    multi: boolean,
    escape = BACKSLASH,
    kind = Kind.String
  ): void {
    const first = close.charCodeAt(0);
    let to = this.pos + open;
    while (to < this.end) {
      const c = this.code.charCodeAt(to);
      if (c === escape) to += 2;
      else if (c === first && (close.length === 1 || this.code.startsWith(close, to))) {
        to += close.length;
        break;
      } else if (c === NEWLINE && !multi) break;
      else to += 1;
    }
    this.takeTo(to, kind);
    this.value = true;
  }

  push(step: Step, state?: any, end = this.end): void {
    if (this.frames.length >= MAX_DEPTH) return;
    this.end = Math.min(end, this.end);
    this.frames.push({ step, end: this.end, state });
  }

  pop(): void {
    if (this.frames.length === 1) return;
    this.frames.pop();
    this.end = this.frames[this.frames.length - 1].end;
  }
}
