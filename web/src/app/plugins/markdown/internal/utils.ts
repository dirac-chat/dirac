// How a line of Markdown is taken apart. What reads it, what escapes a text and
// what takes the backslashes out again all go by this, so that they agree. Each
// step looks at every sign a fixed number of times, however many there are.

/** A part of a line, from `start` to `end`. */
export type Token = { start: number; end: number } & (
  | { kind: 'text' | 'address' }
  /** Signs that may begin or end a format, all of one kind. */
  | { kind: 'mark' }
  /** Such signs, or a link, after backslashes: the last backslash makes them text. */
  | { kind: 'escaped' }
  /** Code, with as many backticks on each side. */
  | { kind: 'code'; ticks: number }
  /** `[words](address)`, with the place where the words end. */
  | { kind: 'link'; wordsEnd: number }
);

/** What begins a block when a line starts with it and goes on. */
export const BLOCK_START = /^(\\*)(#{1,6} |>|[-*] |(?:\d{1,3}|[A-Za-z])\. )/;

// An address ends before the signs that text has in HTML.
const TOKEN =
  /(\\+)|(`+)|([a-z][a-z0-9+.-]{1,9}:\/\/(?:(?!&(?:lt|gt|quot);)[^\s`"<>\\])+)|(\*+|_+|~{2,}|\|{2,})|\[/gi;
const MARK = /`+|\*+|_+|~{2,}|\|{2,}/y;
const LINK_ADDRESS = /\(https?:\/\/[^\s)]/iy;

/** For each row of backticks the next one that is as long, if there is one. */
const codeEnds = (text: string): Map<number, number> => {
  const ends = new Map<number, number>();
  const next = new Map<number, number>();
  Array.from(text.matchAll(/`+/g))
    .reverse()
    .forEach(({ 0: row, index }) => {
      const end = next.get(row.length);
      if (end !== undefined) ends.set(index, end + row.length);
      next.set(row.length, index);
    });
  return ends;
};

/** For each opening bracket its closing one; round ones only within one word. */
const bracketEnds = (text: string, codes: Map<number, number>): Map<number, number> => {
  const ends = new Map<number, number>();
  const square: number[] = [];
  let round: number[] = [];
  const signs = /`+|[[\]()]|\s/g;
  for (let match = signs.exec(text); match; match = signs.exec(text)) {
    const { 0: sign, index } = match;
    const codeEnd = sign.startsWith('`') ? codes.get(index) : undefined;
    if (codeEnd !== undefined) signs.lastIndex = codeEnd;
    else if (sign === '[') square.push(index);
    else if (sign === '(') round.push(index);
    else if (sign === ']' || sign === ')') {
      const begun = (sign === ']' ? square : round).pop();
      if (begun !== undefined) ends.set(begun, index);
    } else if (!sign.startsWith('`')) round = [];
  }
  return ends;
};

/** The parts of a line, in order and without a gap. */
export const tokensOf = (text: string, withLinks = true): Token[] => {
  const codes = codeEnds(text);
  const brackets = withLinks && text.includes('](') ? bracketEnds(text, codes) : undefined;
  const linkAt = (start: number): Token | undefined => {
    const wordsEnd = brackets?.get(start);
    if (wordsEnd === undefined || !text.slice(start + 1, wordsEnd).trim()) return undefined;
    LINK_ADDRESS.lastIndex = wordsEnd + 1;
    const end = LINK_ADDRESS.test(text) ? brackets?.get(wordsEnd + 1) : undefined;
    return end === undefined ? undefined : { kind: 'link', start, end: end + 1, wordsEnd };
  };

  const tokens: Token[] = [];
  let at = 0;
  const add = (token: Token) => {
    if (token.start > at) tokens.push({ kind: 'text', start: at, end: token.start });
    tokens.push(token);
    at = token.end;
    TOKEN.lastIndex = at;
  };
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(text); match; match = TOKEN.exec(text)) {
    const { 0: found, 1: slashes, 2: ticks, 3: address, 4: mark, index: start } = match;
    const end = start + found.length;
    if (slashes) {
      MARK.lastIndex = end;
      const escaped = MARK.exec(text)?.[0].length ?? (linkAt(end) ? 1 : 0);
      if (escaped > 0) add({ kind: 'escaped', start, end: end + escaped });
    } else if (ticks) {
      const codeEnd = codes.get(start);
      if (codeEnd !== undefined) add({ kind: 'code', start, end: codeEnd, ticks: found.length });
      else add({ kind: 'text', start, end });
    } else if (address) add({ kind: 'address', start, end });
    else if (mark) add({ kind: 'mark', start, end });
    else {
      const link = linkAt(start);
      if (link) add(link);
    }
  }
  if (at < text.length) tokens.push({ kind: 'text', start: at, end: text.length });
  return tokens;
};

const isWord = (sign: string): boolean => /[\p{L}\p{M}\p{N}]/u.test(sign);

/**
 * Whether signs may begin a format and whether they may end one, by what
 * stands beside them. `edge` stands for what is beside them at the ends of the
 * text: nothing, or something that is not known.
 */
export const sidesOf = (
  text: string,
  start: number,
  end: number,
  edge: 'nothing' | 'unknown'
): { begins: boolean; ends: boolean } => {
  const sign = text[start];
  const length = end - start;
  if (sign === '|') return { begins: true, ends: true };
  // A row of one sign is a line to write on, or a joke.
  if (length > (sign === '~' ? 2 : 3)) return { begins: false, ends: false };
  // By code points: a letter may take two units.
  const before = start > 0 ? Array.from(text.slice(Math.max(0, start - 2), start)).pop() : '';
  const after = end < text.length ? String.fromCodePoint(text.codePointAt(end) ?? 0) : '';
  const touches = (beside: string | undefined) => (beside ? /\S/.test(beside) : edge === 'unknown');
  // Underscores within a word are part of it.
  const apart = (beside: string | undefined) => sign !== '_' || !beside || !isWord(beside);
  return {
    begins: touches(after) && apart(before),
    ends: touches(before) && apart(after),
  };
};
