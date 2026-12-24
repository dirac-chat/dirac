/** Letters that run from the right, and signs that set the direction of what follows them. */
const TURNS =
  /[\u0590-\u08FF\u200F\u202A-\u202E\u2066-\u2069\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

const APART = '\u2068';
const END = '\u2069';

/**
 * A name for a sentence that is plain text: it runs its own way, and the words
 * around it run theirs, whatever is in it. In a page `b` and `bdi` do the same.
 */
export const nameInWords = (name: string): string => {
  if (!TURNS.test(name)) return name;
  // What is set apart in the name ends in it, and nothing in it ends the name.
  let open = 0;
  const own = Array.from(name).filter((sign) => {
    if (sign >= '\u2066' && sign <= APART) open += 1;
    if (sign !== END) return true;
    if (open === 0) return false;
    open -= 1;
    return true;
  });
  return `${APART}${own.join('')}${END.repeat(open + 1)}`;
};
