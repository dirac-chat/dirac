import { BLOCK_START, withBackslashes, withoutBackslashes } from './internal';

type ProcessInline = (text: string) => string;

/** A text with a backslash before the signs that would be read as Markdown. */
export const escapeMarkdownInlineSequences = withBackslashes;

/** A text as it reads: without the backslashes that keep its signs from being Markdown. */
export const unescapeMarkdownInlineSequences = withoutBackslashes;

/** A line that is no block of Markdown though it may look like one. */
export const escapeMarkdownBlockSequences = (
  line: string,
  processInline: ProcessInline
): string => {
  const [begun] = BLOCK_START.exec(line) ?? [''];
  return `${begun && '\\'}${begun}${processInline(line.slice(begun.length))}`;
};

/** The line as it reads, without the backslash that keeps it from being a block. */
export const unescapeMarkdownBlockSequences = (
  line: string,
  processInline: ProcessInline
): string => {
  const [begun, slashes] = BLOCK_START.exec(line) ?? [];
  if (!begun || !slashes) return processInline(line);
  return `${begun.slice(1)}${processInline(line.slice(begun.length))}`;
};
