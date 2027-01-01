// How late a browser plays somebody's sound, from samples of its receiver.

const ROUND = 2 ** 32;
const CLOCK = 48;

/**
 * For each sample how many ms after its time the sound played then was made, `late`, and how long
 * what was played since the sample before had waited in the browser, `waited`. `late` is counted from
 * the sample that was least late, which can be late itself: what it says is the least it was. Both are
 * undefined where the browser does not tell them.
 *
 * @param {{ at: number, source: number, rtp?: number, played?: number, delay?: number, count?: number }[]} samples
 *   `at` by the wall clock; `rtp` the time in the sound of what was played last, and `played` when, by
 *   the browser; `delay` and `count` its jitter buffer's sums
 * @returns {{ at: number, late?: number, waited?: number }[]}
 */
export const playedLate = (samples) => {
  const offsets = samples.map(({ source, rtp, played }, i) => {
    if (rtp === undefined || played === undefined) return undefined;
    // The clock of another connection begins anywhere, and comes round once in a day.
    const first = samples.find((one) => one.source === source && one.rtp !== undefined);
    const since = ((((rtp - first.rtp) % ROUND) + ROUND + ROUND / 2) % ROUND) - ROUND / 2;
    // One that stands still since the sample before played nothing.
    const before = samples[i - 1];
    if (before?.source === source && before.rtp === rtp) return undefined;
    return played - first.played - since / CLOCK;
  });
  return samples.map(({ at, source, delay, count }, i) => {
    const same = offsets.filter((one, j) => one !== undefined && samples[j].source === source);
    const before = samples[i - 1];
    const played = before?.source === source ? count - before.count : 0;
    return {
      at,
      late: offsets[i] === undefined ? undefined : Math.round(offsets[i] - Math.min(...same)),
      waited: played > 0 ? Math.round(((delay - before.delay) / played) * 1000) : undefined,
    };
  });
};

/**
 * Whether the sound is played without much delay now: in the second before `now`, of which there are
 * three samples at least, by all the browser tells. One that stands still has none.
 *
 * @param {{ at: number, late?: number, waited?: number }[]} told what `playedLate` gives
 * @param {number} now
 * @param {number} most
 */
export const playsInTime = (told, now, most = 500) => {
  const last = told.filter(({ at }) => at > now - 1_000);
  const all = last.flatMap(({ late, waited }) => [late, waited]).filter((ms) => ms !== undefined);
  return last.length >= 3 && all.length > 0 && all.every((ms) => ms < most);
};

/**
 * How late, at the least, what was played at `at` came, by the samples on both sides of it: a browser
 * that catches up is less late at the next one.
 *
 * @param {{ at: number, late?: number }[]} told
 * @param {number} at
 */
export const leastLate = (told, at) => {
  const known = told.filter(({ late }) => late !== undefined);
  const both = [known.findLast((one) => one.at <= at), known.find((one) => one.at >= at)];
  const all = both.flatMap((one) => (one ? [Number(one.late)] : []));
  return all.length > 0 ? Math.min(...all) : undefined;
};
