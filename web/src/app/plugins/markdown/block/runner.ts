import { afterMatch, beforeMatch } from '../internal';
import { BlockMDParser, BlockMDRule } from './type';

/**
 * Parses block-level markdown text into HTML using defined block rules.
 *
 * @param text - The text to parse.
 * @param rule - The markdown rule to run.
 * @param parse - A function that run the parser on remaining parts..
 * @param parseInline - Optional function to parse inline elements.
 * @returns The text with the markdown rule applied or `undefined` if no match is found.
 */
export const runBlockRule = (
  text: string,
  rule: BlockMDRule,
  parse: BlockMDParser,
  parseInline?: (txt: string) => string
): string | undefined => {
  const parts: string[] = [];
  let rest = text;
  for (;;) {
    const match = rule.match(rest);
    if (!match) break;
    parts.push(parse(beforeMatch(rest, match), parseInline), rule.html(match, parseInline));
    rest = afterMatch(rest, match);
  }
  if (parts.length === 0) return undefined;
  parts.push(parse(rest, parseInline));
  return parts.join('');
};
