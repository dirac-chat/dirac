// The language of code that names none, when the code itself says so beyond
// doubt. Anything less stays plain: a wrong guess is worse than none.

const SHEBANGS: [RegExp, string][] = [
  [/\b(?:ba|z|k|da)?sh\b/, 'sh'],
  [/\bpython[\d.]*\b/, 'python'],
  [/\b(?:node|bun)\b/, 'js'],
  [/\bdeno\b/, 'ts'],
  [/\bruby\b/, 'ruby'],
  [/\bperl\b/, 'perl'],
  [/\bphp\b/, 'php'],
  [/\blua\b/, 'lua'],
  [/\bfish\b/, 'fish'],
  [/\bpwsh\b/, 'powershell'],
];

/** Longer texts are not parsed to find out that they are JSON. */
const JSON_AT_MOST = 20_000;

const isJson = (code: string): boolean => {
  if (code.length > JSON_AT_MOST) return false;
  const text = code.trim();
  // A name in quotes, or objects in a list: `{}` and `[1]` are anything.
  if (!/^(?:\{\s*"|\[\s*\{\s*")/.test(text) || !/[}\]]$/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** The name of the language the text surely is in, or undefined. */
export const surelyIn = (code: string): string | undefined => {
  const start = code.slice(0, 400);
  if (start.startsWith('#!')) {
    const [line] = start.split('\n');
    return SHEBANGS.find(([pattern]) => pattern.test(line))?.[1];
  }
  if (/^\s*<\?php\b/.test(start)) return 'php';
  if (/^\s*<\?xml\s/.test(start)) return 'xml';
  if (/^\s*<!doctype html/i.test(start)) return 'html';
  if (/^(?:diff --git |--- \S.*\n\+\+\+ \S|@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/m.test(start))
    return 'diff';
  return isJson(code) ? 'json' : undefined;
};
