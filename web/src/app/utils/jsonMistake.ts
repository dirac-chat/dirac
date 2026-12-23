const WORDS = ['true', 'false', 'null'];
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

const isBlank = (character: string | undefined) =>
  character === ' ' || character === '\t' || character === '\n' || character === '\r';

/**
 * Where a text stops being JSON, or undefined when it is JSON. Blanks around
 * it do not count. `JSON.parse` only says that a text is wrong: many browsers
 * do not name the place, or name it by line, or for the text without what was
 * trimmed off it.
 */
export const jsonMistake = (text: string): number | undefined => {
  let at = text.length - text.trimStart().length;
  /** The objects and lists around the place, by what closes them. */
  const open: string[] = [];

  const skipBlanks = () => {
    while (isBlank(text[at])) at += 1;
  };

  /** Goes past `token` if it is next. */
  const take = (token: string): boolean => {
    if (!text.startsWith(token, at)) return false;
    at += token.length;
    return true;
  };

  /** Goes past a string, or stands where it is wrong. */
  const takeString = (): boolean => {
    if (!take('"')) return false;
    while (at < text.length && text[at] >= ' ') {
      if (take('"')) return true;
      if (text[at] === '\\') {
        const escape = text.slice(at, at + 6);
        if (/^\\["\\/bfnrt]/.test(escape)) at += 2;
        else if (/^\\u[\da-fA-F]{4}$/.test(escape)) at += 6;
        else return false;
      } else {
        at += 1;
      }
    }
    return false;
  };

  const takeNumber = (): boolean => {
    NUMBER.lastIndex = at;
    if (!NUMBER.test(text)) return false;
    at = NUMBER.lastIndex;
    return true;
  };

  /** Goes past the name of an object's next value, and its colon. */
  const takeName = (): boolean => {
    skipBlanks();
    if (!takeString()) return false;
    skipBlanks();
    return take(':');
  };

  for (;;) {
    // A value, or the start of one that holds others.
    skipBlanks();
    let ended = true;
    if (take('{')) {
      open.push('}');
      skipBlanks();
      if (text[at] !== '}') {
        if (!takeName()) return at;
        ended = false;
      }
    } else if (take('[')) {
      open.push(']');
      skipBlanks();
      ended = text[at] === ']';
    } else if (text[at] === '"') {
      if (!takeString()) return at;
    } else if (!WORDS.some(take) && !takeNumber()) {
      return at;
    }

    // What ends here with it, up to the next value.
    while (ended) {
      skipBlanks();
      if (open.length === 0) return text.slice(at).trim() === '' ? undefined : at;
      if (take(open[open.length - 1])) {
        open.pop();
      } else {
        if (!take(',')) return at;
        if (open[open.length - 1] === '}' && !takeName()) return at;
        ended = false;
      }
    }
  }
};
