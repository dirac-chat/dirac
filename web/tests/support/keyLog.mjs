// Which key somebody's sound and picture were locked with, and when the other had it, by both logs.

/** What of `text` tells of a key since `from`: when, and which. */
const keysIn = (text, line, time, from) =>
  [...text.matchAll(line)]
    .map(([, when, number]) => ({ at: time(when), number: Number(number) }))
    .filter(({ at }) => at >= from);

/**
 * The way of the app's own key in a call of two that began at `from`: `used` is the one its sound and
 * picture are locked with at `until`, `sent` when that first went to the other, by the app's log, and
 * `came` when the browser had it, by the browser's. `Infinity` is never. `told` is when the browser's
 * log ends: what it does not have by then may have come later. A log that is full says nothing.
 *
 * @param {{ app: string, browser: string, from: number, until: number, now?: number }} given
 * @returns {{ used: number | undefined, sent: number, came: number, told: number }}
 */
export const keyWay = ({ app, browser, from, until, now = Date.now() }) => {
  // The browser's log has the time of day alone.
  const today = (when) => {
    const at = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T${when}Z`);
    return at > now + 60_000 ? at - 86_400_000 : at;
  };
  const used = keysIn(app, /^(\S+Z) .*another own key, number (\d+)$/gm, Date.parse, from).findLast(
    ({ at }) => at <= until
  )?.number;
  const first = (all) => all.find(({ number }) => number === used)?.at ?? Infinity;
  return {
    used,
    sent: first(keysIn(app, /^(\S+Z) .*own call: key (\d+) sent to [1-9]\d*$/gm, Date.parse, from)),
    came: first(keysIn(browser, /^(\S+) another's key (\d+), in use$/gm, today, from)),
    told: / the log is full$/.test(browser.trimEnd())
      ? -Infinity
      : today(browser.trimEnd().split('\n').at(-1).split(' ')[0]) || -Infinity,
  };
};

/** How long after `start`, or after the key came if that was later, all was `opened`; or never. */
export const openedAfter = ({ opened, start, came }) =>
  Number.isFinite(opened) && Number.isFinite(came) ? opened - Math.max(start, came) : Infinity;
