/** What a key puts in place of a part of the text, and what is selected then. */
export type CodeEdit = {
  from: number;
  to: number;
  put: string;
  select: [number, number];
};

export type CodeKey = 'indent' | 'outdent' | 'newline';

const STEP = '  ';
const indentOf = (line: string): string => /^[ \t]*/.exec(line)?.[0] ?? '';
const startOfLine = (text: string, at: number): number => text.lastIndexOf('\n', at - 1) + 1;
const endOfLine = (text: string, at: number): number => {
  const end = text.indexOf('\n', at);
  return end < 0 ? text.length : end;
};

const newline = (text: string, start: number, end: number): CodeEdit => {
  const indent = indentOf(text.slice(startOfLine(text, start), start));
  const opens = /[[{]$/.test(text.slice(0, start));
  const closes = opens && /^[\]}]/.test(text.slice(end));
  const inner = `\n${indent}${opens ? STEP : ''}`;
  const caret = start + inner.length;
  return {
    from: start,
    to: end,
    put: closes ? `${inner}\n${indent}` : inner,
    select: [caret, caret],
  };
};

const shift = (text: string, start: number, end: number, back: boolean): CodeEdit => {
  const from = startOfLine(text, start);
  // A selection that ends at a line's beginning does not reach into that line.
  const last = end > start && text[end - 1] === '\n' ? end - 1 : end;
  const to = endOfLine(text, last);
  const lines = text.slice(from, to).split('\n');
  const shifted = lines.map((line) => {
    if (!back) return line && STEP + line;
    return line.replace(/^(\t| {1,2})/, '');
  });
  const put = shifted.join('\n');
  const first = shifted[0].length - lines[0].length;
  return {
    from,
    to,
    put,
    select: [Math.max(from, start + first), Math.max(from, end + put.length - (to - from))],
  };
};

/** What Tab, Shift and Tab, and Enter do in a field for code. */
export const codeEdit = (text: string, start: number, end: number, key: CodeKey): CodeEdit => {
  if (key === 'newline') return newline(text, start, end);
  if (key === 'indent' && start === end) {
    return { from: start, to: end, put: STEP, select: [start + 2, start + 2] };
  }
  return shift(text, start, end, key === 'outdent');
};
