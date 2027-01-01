// How long sound or pictures still went out after a device was turned off, by the app's own log.

const LINE =
  /(microphone|camera) off: (?:the last (?:sound|picture) went on (-?\d+) ms after the word, at (\d+)|no (?:sound|picture) went through the gate)/g;

const WORD =
  /the word of (\d+): in the second before it the main thread took (\d+) ms to a turn, over (\d+) ms before, (\d+) of them at work, and another one (\d+) ms/g;

/**
 * Every time a device went off in the app's log: how long after the word reached the app its last
 * sound or picture went on, and when that was. With `none` instead, nothing ever went through the
 * gate: after somebody spoke that is an alarm, as nothing guards the device then.
 *
 * @param {string} log
 */
export const offsIn = (log) =>
  [...log.matchAll(LINE)].map(([, device, after, at]) =>
    at ? { device, afterWord: Number(after), at: Number(at) } : { device, none: true }
  );

/**
 * How the app's main thread fared in the second before each word of the page that turned something
 * off: its `longest` way in ms from one turn to the next, which it has every 50 ms where nothing holds
 * it, how long before the word that `ended`, how much of it it was at work, and the longest of another
 * thread of the app. It held a press up only if it ended less than `onItsWay` before the word.
 *
 * @param {string} log
 */
export const wordsIn = (log) =>
  [...log.matchAll(WORD)].map((found) => {
    const [word, longest, ended, atWork, another] = found.slice(1).map(Number);
    return { word, longest, ended, atWork, another };
  });

/**
 * The same with the `presses` in the page they came of, `{ device, at }`: `afterPress` is missing for
 * what was turned off outside the page. A press without a time comes with neither: the device was off
 * already, or on again within a second.
 *
 * Where a press took to its word is told of each: `inPage` until the page gave it out, by `sent`, the
 * times it gave any out, `onItsWay` until the app had it, and the main thread by `words`.
 *
 * @param {{ device: string, afterWord?: number, at?: number, none?: boolean }[]} offs
 * @param {{ device: string, at: number }[]} presses
 * @param {number[]} [sent]
 * @param {ReturnType<typeof wordsIn>} [words]
 */
export const offTimes = (offs, presses, sent = [], words = []) => {
  const left = [...presses];
  const timed = offs.map(({ device, afterWord, at, none }) => {
    if (none) return { device, none };
    // The word comes after its press; the clocks are one, and rounded.
    const word = at - afterWord;
    const found = left.findLastIndex((one) => one.device === device && one.at <= word + 5);
    const [press] = found < 0 ? [] : left.splice(found, 1);
    if (!press) return { device, afterWord };
    const out = sent.find((time) => time >= press.at && time <= word + 5);
    const { longest, ended, atWork, another } =
      words.find((one) => Math.abs(one.word - word) <= 5) ?? {};
    return {
      device,
      afterWord,
      afterPress: at - press.at,
      ...(out === undefined ? {} : { inPage: out - press.at, onItsWay: word - out }),
      ...(longest === undefined ? {} : { mainThread: { longest, ended, atWork, another } }),
    };
  });
  return [...timed, ...left.map(({ device }) => ({ device }))];
};

/** Those that took `limit` ms or longer, by either time. */
export const tooLate = (times, limit) =>
  times.filter(({ afterWord = 0, afterPress = 0 }) => Math.max(afterWord, afterPress) >= limit);

const TOLD =
  /^(\S+Z) .*(microphone|camera) off: the last (?:sound|picture) went on (-?\d+) ms after the word, at (\d+)/gm;

/**
 * How late the app's main thread came to its look at the gate, a second after each word that turned
 * something off: a press in that time would have waited as long, with the sound going on.
 *
 * @param {string} log
 */
export const looksIn = (log) =>
  [...log.matchAll(TOLD)].map(([, told, device, after, at]) => ({
    device,
    at: Number(at),
    late: Math.round(Date.parse(told) - (Number(at) - Number(after)) - 1_000),
  }));
