import { Code, Row, addressesIn, codesIn, withoutBackslashes } from '../internal';

/** A format in a line: from `start` to `end`, with its words from `from` to `to`. */
type Format = { start: number; end: number; from: number; to: number; tag: string; name: string };

/** Finds the first format of one kind that begins at or after `from` and ends by `to`. */
type Find = (from: number, to: number) => Format | undefined;

const isSpace = (sign: string): boolean => /\s/.test(sign);
/** Whether a letter or a number stands before or at a place. A letter may take two units. */
const isWordBefore = (text: string, at: number): boolean =>
  /[\p{L}\p{N}]$/u.test(text.slice(Math.max(0, at - 2), at));
const isWordAt = (text: string, at: number): boolean =>
  /^[\p{L}\p{N}]/u.test(text.slice(at, at + 2));

/** The first of these, which are in order, that ends after a place. */
const firstAfter = (rows: Row[], at: number): number => {
  let [low, high] = [0, rows.length];
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (rows[middle].end > at) high = middle;
    else low = middle + 1;
  }
  return low;
};

/**
 * Where the address of a link ends, behind the bracket that closes it. Those
 * opened within it are closed first, and are no more than two in each other.
 */
const addressEnd = (text: string, start: number): number | undefined => {
  let depth = 0;
  for (let at = start; at < text.length; at += 1) {
    const sign = text[at];
    if (isSpace(sign)) return undefined;
    if (sign === '(') depth += 1;
    if (depth > 2) return undefined;
    if (sign === ')') {
      if (depth === 0) return at > start ? at + 1 : undefined;
      depth -= 1;
    }
  }
  return undefined;
};

/** What finds each kind of format in a line, whose code is known. */
const finders = (text: string, codes: Code[]): Find[] => {
  const rows: Record<string, Row[]> = { '*': [], _: [], '~': [], '|': [] };
  const escaped: Row[] = [];
  const brackets: Row[] = [];
  /** The addresses of links, from the bracket that ends their words. */
  const targets: Row[] = [];
  let code = 0;
  Array.from(text.matchAll(/\*+|_+|~+|\|+|\\(?=[*_~`|])|\[|\]\(https?:\/\//g)).forEach((match) => {
    const { 0: signs, index: start } = match;
    while (code < codes.length && codes[code].end <= start) code += 1;
    if (code < codes.length && codes[code].start <= start) return;
    const row = { start, end: start + signs.length };
    if (signs === '\\') escaped.push({ start, end: start + 2 });
    else if (signs === '[') brackets.push(row);
    else if (signs.startsWith(']')) {
      const end = addressEnd(text, row.end);
      if (end !== undefined) targets.push({ start, end });
    } else rows[signs[0]].push(row);
  });

  const addresses = addressesIn(text, codes);
  const inAddress = (at: number, from: number): boolean => addresses[at] >= from;
  const isEscaped = (at: number, from: number): boolean => at > from && text[at - 1] === '\\';

  /** Two signs on each side. A longer row lends its last two. */
  const double =
    (sign: string, name: string, attributes = '', wholeWords = false): Find =>
    (from, to) => {
      const all = rows[sign];
      for (let index = firstAfter(all, from); all[index]?.end < to; index += 1) {
        const { end } = all[index];
        let start = Math.max(all[index].start, from);
        if (isEscaped(start, from)) start += 1;
        const length = end - start;
        const begins =
          length === 2 ||
          // More of them alone are a line to write on, or a joke.
          (length > 2 && !isSpace(text[end]));
        if (
          begins &&
          !inAddress(start, from) &&
          !(wholeWords && start > from && isWordBefore(text.slice(from, start), start - from))
        ) {
          for (let other = index + 1; all[other]?.start < to - 1; other += 1) {
            const last = Math.min(all[other].end, to);
            const many = last - all[other].start;
            if (
              (many > 2 || (many === 2 && text[all[other].start - 1] !== '\\')) &&
              !(wholeWords && last < to && isWordAt(text, last))
            ) {
              const mark = sign + sign;
              const tag = `<${name} data-md="${mark}"${attributes}>`;
              return { start, end: last, from: start + 2, to: last - 2, tag, name };
            }
          }
          // Where this one does not end, none after it does.
          return undefined;
        }
      }
      return undefined;
    };

  /**
   * For each row that begins from `first` on where a format of one sign ends
   * whose words go on at its start, or -1. Two pairs within such a format stand
   * for each other, so that neither of them ends it.
   */
  const singleEnds = (sign: string, first: number, to: number, wholeWords: boolean) => {
    const all = rows[sign];
    let count = 0;
    while (all[first + count]?.start < to) count += 1;
    const ends = new Int32Array(count + 1).fill(-1);
    /** The same where the first two signs of the row belong to a pair. */
    const endsPaired = new Int32Array(count + 1).fill(-1);
    let next = 0;
    for (let index = count - 1; index >= 0; index -= 1) {
      const { start } = all[first + index];
      const end = Math.min(all[first + index].end, to);
      const before = text[start - 1];
      // A sign with a backslash is text, and no part of a pair.
      const isText = before === '\\';
      const length = end - start - (isText ? 1 : 0);
      const closes = !(wholeWords && end < to && isWordAt(text, end));
      const beyond = ends[index + 1];
      const last = closes ? end : beyond;
      const paired = next >= 2 ? endsPaired[index + 1] : last;
      if (length === 0) {
        ends[index] = beyond;
        endsPaired[index] = endsPaired[index + 1];
      } else {
        if (length > 1) ends[index] = paired;
        else ends[index] = !isText && isSpace(before) ? beyond : last;
        if (length === 2) endsPaired[index] = beyond;
        else endsPaired[index] = length === 3 ? last : paired;
        next = length;
      }
    }
    return { first, ends };
  };

  /** One sign on each side: the last of a row begins, and the last of a row ends. */
  const single = (sign: string, wholeWords: boolean): Find => {
    // By where the text ends that is looked through.
    const knownEnds = new Map<number, ReturnType<typeof singleEnds>>();
    return (from, to) => {
      const all = rows[sign];
      const first = firstAfter(all, from);
      if (!(all[first]?.end < to)) return undefined;
      let known = knownEnds.get(to);
      if (!known || first < known.first) {
        known = singleEnds(sign, first, to, wholeWords);
        knownEnds.set(to, known);
      }
      const { ends } = known;
      for (let index = first; all[index]?.end < to; index += 1) {
        const { end } = all[index];
        const start = end - 1;
        const alone = start === Math.max(all[index].start, from);
        const closed = ends[index + 1 - known.first];
        if (
          closed >= 0 &&
          !isSpace(text[end]) &&
          !inAddress(start, from) &&
          !(alone && isEscaped(start, from)) &&
          !(wholeWords && alone && isWordBefore(text.slice(from, start), start - from))
        ) {
          const tag = `<i data-md="${sign}">`;
          return { start, end: closed, from: end, to: closed - 1, tag, name: 'i' };
        }
      }
      return undefined;
    };
  };

  const link: Find = (from, to) => {
    const bracket = brackets[firstAfter(brackets, from)];
    if (!bracket) return undefined;
    // There is at least one letter in it.
    for (let index = firstAfter(targets, bracket.end); targets[index]?.start < to; index += 1) {
      const { start, end } = targets[index];
      if (end <= to && start > bracket.end) {
        const tag = `<a data-md href="${text.slice(start + 2, end - 1)}">`;
        return { start: bracket.start, end, from: bracket.end, to: start, tag, name: 'a' };
      }
    }
    return undefined;
  };

  /** A sign that a backslash makes text. */
  const escape: Find = (from, to) => {
    for (let index = firstAfter(escaped, from + 1); escaped[index]?.end <= to; index += 1) {
      const { start, end } = escaped[index];
      if (!inAddress(start, from))
        return { start, end, from: start + 1, to: end, tag: '', name: '' };
    }
    return undefined;
  };

  return [
    double('*', 'strong'),
    double('_', 'u', '', true),
    double('~', 's'),
    double('|', 'span', ' data-mx-spoiler'),
    single('*', false),
    single('_', true),
    link,
    escape,
  ];
};

/** A part of the line that is read by itself: the line, or the words of a format. */
type Stretch = {
  /** How far it has been read. */
  at: number;
  to: number;
  /** The next format of each kind; null when there is none, undefined when it is to be looked for. */
  next: (Format | null | undefined)[];
  /** What ends it. */
  tag: string;
};

/**
 * Reads the formats of a line. Of those that could begin next the first one
 * does, and what it holds is read as a line of its own. Each format gets its
 * tags, or with `keepsSigns` the signs that it was typed with.
 */
const readInline = (text: string, keepsSigns: boolean): string => {
  const codes = codesIn(text);
  const finds = finders(text, codes);
  const parts: string[] = [];
  let code = 0;
  /** Takes the text up to a place as it is, with the code in it. */
  const take = (from: number, to: number) => {
    let at = from;
    for (; code < codes.length && codes[code].start < to; code += 1) {
      const { start, end, ticks } = codes[code];
      const inside = text.slice(start + ticks, end - ticks);
      const signs = text.slice(start, start + ticks);
      parts.push(text.slice(at, start));
      if (keepsSigns) parts.push(signs, withoutBackslashes(inside), signs);
      else parts.push(`<code data-md="${signs}">`, inside, '</code>');
      at = end;
    }
    parts.push(text.slice(at, to));
  };

  // Not a function that calls itself: a long row of signs holds very many formats.
  const open: Stretch[] = [{ at: 0, to: text.length, next: finds.map(() => undefined), tag: '' }];
  for (let stretch = open.pop(); stretch; stretch = open.pop()) {
    const { at, to, next, tag } = stretch;
    let first: Format | undefined;
    for (let kind = 0; kind < finds.length; kind += 1) {
      let found = next[kind];
      if (found === undefined || (found && found.start < at)) {
        found = finds[kind](at, to) ?? null;
        next[kind] = found;
      }
      if (found && (!first || found.start < first.start)) first = found;
    }
    if (first) {
      take(at, first.start);
      const { name } = first;
      if (name) parts.push(keepsSigns ? text.slice(first.start, first.from) : first.tag);
      // An address takes in what follows it, until it is itself behind.
      const isAddress = text.slice(first.start, first.end).includes('://');
      open.push({ ...stretch, at: first.end, next: isAddress ? finds.map(() => undefined) : next });
      if (name) {
        const inner = { at: first.from, to: first.to, next: finds.map(() => undefined) };
        open.push({
          ...inner,
          tag: keepsSigns ? text.slice(first.to, first.end) : `</${name}>`,
        });
      } else take(first.from, first.to);
    } else {
      take(at, to);
      parts.push(tag);
    }
  }
  return parts.join('');
};

/** The formats of a line of Markdown as HTML. The line is itself HTML: its signs are escaped. */
export const parseInlineMD = (text: string): string => readInline(text, false);

/**
 * The line of Markdown as plain text: as it was typed, but without the
 * backslashes that keep its signs from being formats, the same as in its HTML.
 */
export const plainInlineMD = (text: string): string =>
  text.includes('\\') ? readInline(text, true) : text;
