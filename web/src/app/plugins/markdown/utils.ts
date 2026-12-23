import { BLOCK_START, sidesOf, tokensOf } from './internal';

type ProcessInline = (text: string) => string;

/** A text with a backslash before the signs that would be read as Markdown. */
export const escapeMarkdownInlineSequences = (text: string): string =>
  tokensOf(text)
    .map((token) => {
      const { kind, start, end } = token;
      const part = text.slice(start, end);
      switch (kind) {
        case 'mark': {
          // The text may stand beside something else.
          const { begins, ends } = sidesOf(text, start, end, 'unknown');
          return begins || ends ? `\\${part}` : part;
        }
        case 'escaped':
          return `\\${part}`;
        case 'code': {
          const ticks = part.slice(0, token.ticks);
          const code = part.slice(token.ticks, -token.ticks);
          return `\\${ticks}${escapeMarkdownInlineSequences(code)}\\${ticks}`;
        }
        case 'link':
          return `\\[${escapeMarkdownInlineSequences(part.slice(1))}`;
        case 'text':
          return part.startsWith('`') ? `\\${part}` : part;
        default:
          return part;
      }
    })
    .join('');

/** A text as it reads: without the backslashes that keep its signs from being Markdown. */
export const unescapeMarkdownInlineSequences = (text: string): string =>
  tokensOf(text)
    .map((token) => {
      const { kind, start, end } = token;
      if (kind === 'escaped') return text.slice(start + 1, end);
      if (kind !== 'link') return text.slice(start, end);
      const words = unescapeMarkdownInlineSequences(text.slice(start + 1, token.wordsEnd));
      return `[${words}${text.slice(token.wordsEnd, end)}`;
    })
    .join('');

/** Changes what stands before the start of a block, and with `processInline` what comes after it. */
const processStart = (
  line: string,
  processInline: ProcessInline,
  processSlashes: (slashes: string) => string
): string => {
  const [begun, slashes, sign] = BLOCK_START.exec(line) ?? [];
  if (begun === undefined) return processInline(line);
  return processSlashes(slashes) + sign + processInline(line.slice(begun.length));
};

/** A line that is no block of Markdown though it may look like one. */
export const escapeMarkdownBlockSequences = (line: string, processInline: ProcessInline): string =>
  processStart(line, processInline, (slashes) => `\\${slashes}`);

/** The line as it reads, without the backslash that keeps it from being a block. */
export const unescapeMarkdownBlockSequences = (
  line: string,
  processInline: ProcessInline
): string => processStart(line, processInline, (slashes) => slashes.slice(1));
