import { sidesOf, tokensOf } from '../internal';

/** The tag of each format; one sign and two of it are different ones. */
const TAGS: Record<string, string> = {
  '*': 'i',
  '**': 'strong',
  _: 'i',
  __: 'u',
  '~~': 's',
  '||': 'span',
};
const beginTag = (mark: string): string =>
  `<${TAGS[mark]} data-md="${mark}"${mark === '||' ? ' data-mx-spoiler' : ''}>`;

/** Signs that wait for others to end what they begin. Three may begin two formats. */
type Begun = {
  sign: string;
  /** How many of them are not used yet. */
  left: number;
  /** Where in the output they stand. */
  slot: number;
  tags: string;
  waits: boolean;
};

/**
 * The formats of a line, as they are found from left to right. What ends one
 * makes text of the signs that were begun within it and still wait.
 */
class Formats {
  readonly parts: string[] = [];

  private readonly all: Begun[] = [];

  /** Those that wait, the last at the end. */
  private readonly waiting: Begun[] = [];

  /** The same by their mark; what does not wait any more is dropped when it is met. */
  private readonly byMark = new Map<string, Begun[]>();

  private last(mark: string): Begun | undefined {
    const begun = this.byMark.get(mark);
    while (begun?.length) {
      const last = begun[begun.length - 1];
      if (last.waits && (last.left === 3 || last.left === mark.length)) return last;
      begun.pop();
    }
    return undefined;
  }

  waitsFor(sign: string): boolean {
    return !!this.last(sign) || !!this.last(sign + sign);
  }

  begin(sign: string, count: number) {
    const begun = { sign, left: count, slot: this.parts.length, tags: '', waits: true };
    this.parts.push('');
    this.all.push(begun);
    this.waiting.push(begun);
    (count === 3 ? [1, 2] : [count]).forEach((size) => {
      const mark = sign.repeat(size);
      const others = this.byMark.get(mark);
      if (others) others.push(begun);
      else this.byMark.set(mark, [begun]);
    });
  }

  /** Ends what up to `count` signs can end, the innermost first, and says how many are left. */
  end(sign: string, count: number): number {
    let left = count;
    while (left > 0) {
      const [found] = (left === 3 ? [1, 2] : [left])
        .map((size) => ({ size, begun: this.last(sign.repeat(size)) }))
        .filter(({ begun }) => begun)
        .sort((one, other) => (other.begun?.slot ?? 0) - (one.begun?.slot ?? 0));
      if (!found?.begun) return left;
      const { size, begun } = found;
      const mark = sign.repeat(size);
      while (this.waiting[this.waiting.length - 1] !== begun) {
        const within = this.waiting.pop();
        if (within) within.waits = false;
      }
      begun.tags = beginTag(mark) + begun.tags;
      begun.left -= size;
      if (begun.left === 0) {
        begun.waits = false;
        this.waiting.pop();
      }
      this.parts.push(`</${TAGS[mark]}>`);
      left -= size;
    }
    return 0;
  }

  html(): string {
    this.all.forEach(({ sign, left, slot, tags }) => {
      this.parts[slot] = sign.repeat(left) + tags;
    });
    return this.parts.join('');
  }
}

/** Where an address ends that stands within formats: before the signs that end them. */
const addressEnd = (address: string, formats: Formats): number => {
  const spoilerEnd = formats.waitsFor('|') ? address.indexOf('||') : -1;
  let end = spoilerEnd === -1 ? address.length : spoilerEnd;
  for (let at = end - 1; at > 0 && !/[\p{L}\p{N}/\uD800-\uDFFF]/u.test(address[at]); at -= 1) {
    if ('*_~'.includes(address[at]) && formats.waitsFor(address[at])) end = at;
  }
  return end;
};

const readSigns = (text: string, start: number, end: number, formats: Formats) => {
  const sign = text[start];
  let left = end - start;
  const { begins, ends } = sidesOf(text, start, end, 'nothing');
  if (sign === '|') {
    if (formats.waitsFor(sign)) {
      if (left === 3) formats.parts.push(sign);
      formats.end(sign, 2);
      left = left === 3 ? 0 : left - 2;
    }
    if (left >= 2) {
      formats.begin(sign, 2);
      left -= 2;
    }
  } else {
    if (ends) left = formats.end(sign, left);
    if (begins && left > 0) {
      formats.begin(sign, left);
      left = 0;
    }
  }
  if (left > 0) formats.parts.push(sign.repeat(left));
};

const parseInline = (text: string, withLinks: boolean): string => {
  const formats = new Formats();
  tokensOf(text, withLinks).forEach((token) => {
    const { kind, start, end } = token;
    if (kind === 'mark') readSigns(text, start, end, formats);
    else if (kind === 'escaped') formats.parts.push(text.slice(start + 1, end));
    else if (kind === 'code') {
      const ticks = text.slice(start, start + token.ticks);
      const code = text.slice(start + token.ticks, end - token.ticks);
      formats.parts.push(`<code data-md="${ticks}">${code}</code>`);
    } else if (kind === 'link') {
      const words = parseInline(text.slice(start + 1, token.wordsEnd), false);
      const address = text.slice(token.wordsEnd + 2, end - 1);
      formats.parts.push(`<a data-md href="${address}">${words}</a>`);
    } else if (kind === 'address') {
      let at = start + addressEnd(text.slice(start, end), formats);
      formats.parts.push(text.slice(start, at));
      Array.from(text.slice(at, end).matchAll(/\*+|_+|~{2,}|\|{2,}|[^*_~|]+|./g)).forEach(
        ([part]) => {
          if (/^(?:[*_]|~~|\|\|)/.test(part)) readSigns(text, at, at + part.length, formats);
          else formats.parts.push(part);
          at += part.length;
        }
      );
    } else formats.parts.push(text.slice(start, end));
  });
  return formats.html();
};

/** The formats of a line of Markdown as HTML. The line is itself HTML: its signs are escaped. */
export const parseInlineMD = (text: string): string => parseInline(text, true);
