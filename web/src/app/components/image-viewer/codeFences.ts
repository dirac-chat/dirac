/** A block of code between two rows of three backticks, and where it stands in the text. */
export type CodeFence = { start: number; end: number; language: string; code: string };

const FENCE = '```';
const LANGUAGE = /[^\n`]*/y;

export const codeFences = (text: string): CodeFence[] => {
  const fences: CodeFence[] = [];
  let start = text.indexOf(FENCE);
  while (start >= 0) {
    LANGUAGE.lastIndex = start + FENCE.length;
    const language = LANGUAGE.exec(text)?.[0] ?? '';
    let from = start + FENCE.length + language.length;
    if (text[from] === '\n') from += 1;
    const close = text.indexOf(FENCE, from);
    // Without an end here, no later one has any.
    if (close < 0) break;
    const end = close + FENCE.length;
    fences.push({ start, end, language: language.trim(), code: text.slice(from, close) });
    start = text.indexOf(FENCE, end);
  }
  return fences;
};
