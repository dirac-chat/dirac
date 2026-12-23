/**
 * Runs a command for the words typed after it that it `takes`, then fails for
 * the others, or when there are none: a command never does nothing silently.
 * `what` says what it takes, as in "a user ID".
 */
export const forWords = async (
  typed: string,
  what: string,
  takes: (word: string) => boolean,
  run: (words: string[]) => Promise<unknown>
): Promise<void> => {
  const words = typed.split(/\s+/).filter(Boolean);
  if (words.length === 0) throw new Error(`it needs ${what}`);
  const taken = words.filter(takes);
  if (taken.length > 0) await run(taken);
  const others = words.filter((word) => !takes(word));
  if (others.length > 0) throw new Error(`not ${what}: ${others.join(', ')}`);
};
