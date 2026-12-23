import { MatchResult } from '../internal';
import { InlineMDParser, InlineMDRule } from './type';

/** The next match of a rule, and where in the whole text it starts. */
type Found = { match: MatchResult | null; at: number };

/**
 * Runs rules on the provided text, one match after the other: at any place
 * the rule that matches first from there, and of those that match at the same
 * place the one listed first.
 *
 * @param text - The text to parse.
 * @param rules - The markdown rules to run.
 * @param parse - A function that runs the parser on what a match holds.
 * @param between - What becomes of the text before, between and after the matches.
 * @returns The text with the markdown rules applied.
 */
export const runInlineRules = (
  text: string,
  rules: InlineMDRule[],
  parse: InlineMDParser,
  between: (txt: string) => string = (txt) => txt
): string => {
  const parts: string[] = [];
  let done = 0;
  // Looked for again only once it is passed: a long text is read about once
  // per rule, however many matches it has.
  const found = new Map<InlineMDRule, Found>();
  for (;;) {
    let first: InlineMDRule | undefined;
    for (let index = 0; index < rules.length; index += 1) {
      const rule = rules[index];
      let next = found.get(rule);
      if (!next || (next.match && next.at < done)) {
        const match = rule.match(text.slice(done));
        next = { match, at: done + (match?.index ?? 0) };
        found.set(rule, next);
      }
      const best = first && found.get(first);
      if (next.match && (!best || next.at < best.at)) first = rule;
    }
    const { match, at = 0 } = (first && found.get(first)) ?? {};
    if (!first || !match) break;
    if (at > done) parts.push(between(text.slice(done, at)));
    parts.push(first.html(parse, match));
    done = at + match[0].length;
    // Marks right behind an address are part of it only as long as it is not taken.
    if (match[0].includes('://')) found.clear();
  }
  if (done < text.length) parts.push(between(text.slice(done)));
  return parts.join('');
};
