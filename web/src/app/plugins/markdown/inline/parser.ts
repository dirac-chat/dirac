import {
  BoldRule,
  CodeRule,
  EscapeRule,
  ItalicRule1,
  ItalicRule2,
  LinkRule,
  SpoilerRule,
  StrikeRule,
  UnderlineRule,
} from './rules';
import { runInlineRules } from './runner';
import { InlineMDParser } from './type';

const LeveledRules = [
  BoldRule,
  ItalicRule1,
  UnderlineRule,
  ItalicRule2,
  StrikeRule,
  SpoilerRule,
  LinkRule,
  EscapeRule,
];

const parseMarks: InlineMDParser = (text) => runInlineRules(text, LeveledRules, parseMarks);

/** Stands for the code with this number while the marks around it are read. */
const CODE_PLACE = /\uE000(\d+)\uE001/g;

/**
 * Parses inline markdown text into HTML using defined rules.
 *
 * @param text - The markdown text to be parsed.
 * @returns The parsed HTML or the original text if no markdown was found.
 */
export const parseInlineMD: InlineMDParser = (text) => {
  if (!text.includes('`')) return parseMarks(text);
  // Nothing is a mark within code, but there can be marks around it.
  const codes: string[] = [];
  const placed = runInlineRules(
    text,
    [
      {
        match: CodeRule.match,
        html: (parse, match) => {
          codes.push(CodeRule.html(parse, match));
          return `\uE000${codes.length - 1}\uE001`;
        },
      },
    ],
    parseMarks
  );
  return parseMarks(placed).replace(CODE_PLACE, (place, index) => codes[Number(index)] ?? place);
};
