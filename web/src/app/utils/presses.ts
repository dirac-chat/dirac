/**
 * What was pressed last: whether it is the second press of a double click, told
 * by when and where a hand made both, also on a page that stood still and hears
 * of them at once.
 */
type Press = { at: number; key?: string; x: number; y: number };
/** With when the first was made of those that came quickly one after the other. */
type Followed = Press & { since: number };

/** Longer than between the two presses of a double click. */
const DOUBLE_MS = 500;
/** A finger does not hit the same spot twice; the next row of a list is farther. */
const SAME_PLACE_PX = 24;
/** A click that comes later than this after a press is not of that press. */
const HELD_MS = 5000;

let last: Followed | undefined;
let before: Press | undefined;

/** When an event was made. A page that stood still is told of it only later. */
export const madeAt = ({ timeStamp }: { timeStamp: number }): number => {
  const now = performance.now();
  // Some web engines have counted from elsewhere.
  return timeStamp > now - 60_000 && timeStamp < now ? timeStamp : now;
};

const pressed = (press: Press) => {
  const again =
    last &&
    press.at - last.at < DOUBLE_MS &&
    press.key === last.key &&
    Math.hypot(press.x - last.x, press.y - last.y) <= SAME_PLACE_PX;
  before = last;
  last = { ...press, since: last && again ? last.since : press.at };
};

if (typeof document !== 'undefined') {
  document.addEventListener(
    'pointerdown',
    (evt) => pressed({ at: madeAt(evt), x: evt.clientX, y: evt.clientY }),
    true
  );
  document.addEventListener(
    'keydown',
    (evt) => pressed({ at: madeAt(evt), key: evt.key, x: 0, y: 0 }),
    true
  );
}

/**
 * Whether the click made at `at` is of the second press of a double click, or
 * of a key held down, whose first press was made before `until`. `byKey` says
 * that no pointer made it. One that no press was heard of for, as from a screen
 * reader, is of none before it.
 */
export const isSecondPress = (at: number, byKey: boolean, until = Infinity): boolean =>
  !!last &&
  byKey === (last.key !== undefined) &&
  at - last.at < HELD_MS &&
  last.since < last.at &&
  last.since < until;

/** Whether the last press is of a key, and another key was pressed before it, after `from`. */
export const typedSince = (from: number): boolean =>
  last?.key !== undefined &&
  before?.key !== undefined &&
  before.key !== last.key &&
  before.at > from;
