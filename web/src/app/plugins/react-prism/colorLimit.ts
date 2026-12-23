// How much code is colored, until coloring no longer runs while the page
// draws. For most languages its time grows much faster than the code, most
// of all within one long line; past its limit, code shows as plain text.

import { resolvePrismLanguageId } from './prismLoader';

/** A code block of a message: its language as written there, and its text. */
export type CodePart = { language: string; code: string };

/**
 * The characters one message may have colored: with ordinary lines, and with
 * a longer one. Each was measured to take about a tenth of a second at worst.
 * A language that holds others has the lowest limit of those.
 */
const LIMITS: Record<string, [ordinary: number, longLine: number]> = {
  bash: [500, 500],
  c: [24_000, 8_000],
  clike: [32_000, 6_000],
  cpp: [6_000, 2_000],
  csharp: [2_000, 2_000],
  css: [3_000, 3_000],
  diff: [32_000, 32_000],
  docker: [48_000, 48_000],
  go: [32_000, 32_000],
  haml: [500, 500],
  haxe: [1_000, 1_000],
  ini: [24_000, 24_000],
  java: [4_000, 4_000],
  javascript: [8_000, 2_000],
  json: [48_000, 32_000],
  jsx: [3_000, 2_000],
  kotlin: [12_000, 8_000],
  livescript: [1_000, 1_000],
  lua: [12_000, 4_000],
  markdown: [500, 500],
  markup: [3_000, 2_000],
  mermaid: [1_000, 1_000],
  nix: [8_000, 4_000],
  php: [3_000, 2_000],
  powershell: [8_000, 8_000],
  pug: [500, 500],
  python: [32_000, 6_000],
  ruby: [8_000, 6_000],
  rust: [8_000, 8_000],
  'shell-session': [500, 500],
  sql: [24_000, 16_000],
  swift: [8_000, 8_000],
  toml: [6_000, 6_000],
  tsx: [3_000, 2_000],
  typescript: [12_000, 2_000],
  yaml: [24_000, 3_000],
};

/** For the other languages. */
const OTHERS: [number, number] = [2_000, 2_000];

/** The longest ordinary line. */
const LONG_LINE = 300;

/** How much more is colored of a text that was opened by itself. */
const FILE_FACTOR = 2;

/** How long code may be for one message to color it. */
export const colorLimit = ({ language, code }: CodePart): number => {
  const [ordinary, longLine] = LIMITS[resolvePrismLanguageId(language) ?? ''] ?? OTHERS;
  return code.split('\n').some((line) => line.length > LONG_LINE) ? longLine : ordinary;
};

const colored = new WeakMap<CodePart[], boolean[]>();

/**
 * Whether the code block at `index` of a message is colored. Every block
 * takes its share of what one message may cost, in their order; one that no
 * longer fits is left plain.
 */
export const colorsPart = (parts: CodePart[], index: number): boolean => {
  let fits = colored.get(parts);
  if (!fits) {
    let used = 0;
    fits = parts.map((part) => {
      const share = part.code.length / colorLimit(part);
      if (used + share > 1) return false;
      used += share;
      return true;
    });
    colored.set(parts, fits);
  }
  return fits[index] ?? false;
};

/** Whether a text opened by itself, a file or an event's source, is colored. */
export const colorsFile = (language: string, code: string): boolean =>
  code.length <= FILE_FACTOR * colorLimit({ language, code });
