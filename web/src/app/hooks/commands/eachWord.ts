import { forWords } from '../../utils/commandWords';
import { rateLimited } from '../../utils/rateLimited';
import { reasonOf } from '../../utils/reasonOf';

/** A failure of a command that did a part of what it was asked. */
export class PartlyDone extends Error {
  /** `left` is what is still to do, as it would be typed after the name. */
  constructor(message: string, readonly left: string) {
    super(message);
  }
}

type Failure = { item: string; error: unknown };

/** Fails with the first reason and, where several were asked for, whom it is about. */
export const throwFailures = (failures: Failure[], asked: number) => {
  if (failures.length === 0) return;
  const reason = reasonOf(failures[0].error) || 'unknown error';
  const names = failures.map(({ item }) => item).join(', ');
  throw new Error(asked > 1 ? `${reason} (${names})` : reason);
};

/**
 * Does something for each word typed after a command, one after the other and
 * each once. What could not be done does not hold back the rest. When a part
 * was done, the failure says what is left: the words it failed for or cannot
 * take, and `rest`, which stands behind them.
 */
export const eachWord = async (
  typed: string,
  what: string,
  takes: (word: string) => boolean,
  act: (word: string) => Promise<unknown>,
  rest = ''
): Promise<void> => {
  const done = new Set<string>();
  try {
    await forWords(typed, what, takes, async (words) => {
      const asked = [...new Set(words)];
      const failures = await rateLimited(asked, async (word) => {
        await act(word);
        done.add(word);
      });
      throwFailures(failures, asked.length);
    });
  } catch (error) {
    if (done.size === 0) throw error;
    const left = [...new Set(typed.split(/\s+/).filter((word) => word && !done.has(word)))];
    throw new PartlyDone(reasonOf(error), [...left, rest].filter(Boolean).join(' '));
  }
};
