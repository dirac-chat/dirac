// How long sound or pictures still went out after a device was turned off, by the app's own log.

const LINE =
  /(microphone|camera) off: (?:the last (?:sound|picture) went on (-?\d+) ms after the word, at (\d+)|no (?:sound|picture) went through the gate)/g;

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
 * The same with the `presses` in the page they came of, `{ device, at }`: `afterPress` is missing for
 * what was turned off outside the page. A press without a time comes with neither: the device was off
 * already, or on again within a second.
 *
 * @param {{ device: string, afterWord?: number, at?: number, none?: boolean }[]} offs
 * @param {{ device: string, at: number }[]} presses
 */
export const offTimes = (offs, presses) => {
  const left = [...presses];
  const timed = offs.map(({ device, afterWord, at, none }) => {
    if (none) return { device, none };
    // The word comes after its press; the clocks are one, and rounded.
    const word = at - afterWord;
    const found = left.findLastIndex((one) => one.device === device && one.at <= word + 5);
    const [press] = found < 0 ? [] : left.splice(found, 1);
    return { device, afterWord, ...(press ? { afterPress: at - press.at } : {}) };
  });
  return [...timed, ...left.map(({ device }) => ({ device }))];
};

/** Those that took `limit` ms or longer, by either time. */
export const tooLate = (times, limit) =>
  times.filter(({ afterWord = 0, afterPress = 0 }) => Math.max(afterWord, afterPress) >= limit);
