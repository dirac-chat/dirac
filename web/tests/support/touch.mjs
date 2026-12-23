// A finger on the page. Chromium's own protocol moves a real one. Firefox and
// WebKit offer the tests none: there the page gets the events that a finger
// makes, at the element it came down on. Those do not scroll the page and do
// not press what is under them (`tap()` does, in every browser).

import { isChromium } from './harnessBrowser.mjs';

/** Whether `page` runs in a browser of Chromium, with its protocol. */
export const inChromium = (page) => isChromium(page.context().browser());

const TYPES = {
  touchStart: ['pointerdown', 'touchstart'],
  touchMove: ['pointermove', 'touchmove'],
  touchEnd: ['pointerup', 'touchend'],
  touchCancel: ['pointercancel', 'touchcancel'],
};

/**
 * In the page: the events of fingers at `points`, or lifted from where they
 * were. A finger keeps the element it came down on.
 */
const moveFingers = ({ type, names: [pointerName, touchName], points }) => {
  const lifted = type === 'touchEnd' || type === 'touchCancel';
  const before = window.testFingers ?? [];
  const fingers = lifted
    ? before
    : points.map(([x, y], index) => ({
        x,
        y,
        target: before[index]?.target ?? document.elementFromPoint(x, y),
      }));
  if (fingers.length === 0) throw new Error(`No finger is down for ${type}`);
  window.testFingers = lifted ? [] : fingers;
  // The fingers this is about: at a start those that just came down.
  const changed = type === 'touchStart' ? fingers.slice(before.length) : fingers;
  const common = { bubbles: true, cancelable: type !== 'touchCancel', composed: true };
  changed.forEach(({ target, x, y }) =>
    target.dispatchEvent(
      new PointerEvent(pointerName, {
        ...common,
        clientX: x,
        clientY: y,
        pointerId: 2 + fingers.findIndex((one) => one.x === x && one.y === y),
        pointerType: 'touch',
        isPrimary: fingers[0].x === x && fingers[0].y === y,
        button: type === 'touchMove' ? -1 : 0,
        buttons: lifted ? 0 : 1,
      })
    )
  );
  const made = new Map(fingers.map((finger, index) => [finger, window.makeTouch(finger, index)]));
  const list = (which) => window.touchList(which.map((finger) => made.get(finger)));
  changed[0].target.dispatchEvent(
    new TouchEvent(touchName, {
      ...common,
      touches: list(lifted ? [] : fingers),
      targetTouches: list(lifted ? [] : fingers),
      changedTouches: list(changed),
    })
  );
};

/**
 * In the page: `window.makeTouch` makes a touch from `{ target, x, y, id }`,
 * and `window.touchList` a list of touches for an event. WebKit knows neither
 * as others do: it lets no page construct a touch, and has a call for both.
 */
const defineTouches = () => {
  let constructs = true;
  try {
    new Touch({ identifier: 0, target: document });
  } catch {
    constructs = false;
  }
  window.makeTouch = ({ target, x, y, id }, index = 0) => {
    const identifier = id ?? index + 1;
    const pageX = x + window.scrollX;
    const pageY = y + window.scrollY;
    return constructs
      ? new Touch({ identifier, target, clientX: x, clientY: y, pageX, pageY })
      : document.createTouch(window, target, identifier, pageX, pageY, x, y);
  };
  window.touchList = (touches) => (constructs ? touches : document.createTouchList(...touches));
};

/** Gives `page` and every page it goes to `window.makeTouch` and `window.touchList`. */
export const touchesIn = async (page) => {
  await page.addInitScript(defineTouches);
  await page.evaluate(defineTouches);
};

/**
 * What moves fingers on `page`: `touch('touchStart', [x, y])`,
 * `touch('touchMove', [x, y])`, then `touch('touchEnd')` or
 * `touch('touchCancel')`. With more fingers each has its point. The page has
 * `window.makeTouch` and `window.touchList` then, too.
 */
export const fingerOn = async (page) => {
  await touchesIn(page);
  if (!inChromium(page)) {
    await page.addInitScript(`window.moveFingers = ${moveFingers}`);
    await page.evaluate(`window.moveFingers = ${moveFingers}`);
    return (type, ...points) => page.evaluate(moveFingers, { type, names: TYPES[type], points });
  }
  const cdp = await page.context().newCDPSession(page);
  return (type, ...points) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: points.map(([x, y], id) => ({ x, y, id })),
    });
};

/**
 * Moves one finger down at the first of `points`, through the others 20 ms
 * apart, and up. Where the page makes the events itself it does all of them:
 * a machine that is slow between two calls would make a long press of it.
 */
export const swipeAlong = async (page, touch, points) => {
  const steps = [
    ['touchStart', points[0]],
    ...points.slice(1).map((point) => ['touchMove', point]),
    ['touchEnd'],
  ];
  if (inChromium(page)) {
    for (const [type, ...at] of steps) {
      await touch(type, ...at);
      if (type === 'touchMove') await page.waitForTimeout(20);
    }
    return;
  }
  await page.evaluate(
    async ({ all, names }) => {
      for (const [type, ...at] of all) {
        window.moveFingers({ type, names: names[type], points: at });
        if (type === 'touchMove') await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    { all: steps, names: TYPES }
  );
};
