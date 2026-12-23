// What a person sees of an element, for the suites that check measures: its
// box, its computed styles and the color it stands on.

import assert from 'node:assert/strict';

/** @typedef {import('playwright-core').Locator} Locator */

/** The computed styles named, of the element itself. */
export const styles = (/** @type {Locator} */ locator, ...names) =>
  locator.evaluate((el, props) => {
    const computed = getComputedStyle(el);
    return Object.fromEntries(props.map((name) => [name, computed[name]]));
  }, names);

/** The box of an element, to a hundredth of a pixel. */
export const box = (/** @type {Locator} */ locator) =>
  locator.evaluate((el) => {
    const round = (value) => Math.round(value * 100) / 100;
    const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
    return {
      left: round(left),
      top: round(top),
      right: round(right),
      bottom: round(bottom),
      width: round(width),
      height: round(height),
    };
  });

/**
 * What the area an element scrolls in keeps free beside it: the room for its
 * bar, or the padding in place of one where bars lie over the content. It is
 * another number in each browser.
 */
export const freeBeside = (/** @type {Locator} */ locator) =>
  locator.evaluate((el) => {
    let at = el.parentElement;
    while (at && !/auto|scroll/.test(getComputedStyle(at).overflowY)) at = at.parentElement;
    if (!at) throw new Error('nothing scrolls it');
    return at.offsetWidth - at.clientWidth + parseFloat(getComputedStyle(at).paddingRight);
  });

/** The nearest color painted at or behind an element. */
export const paintedOn = (/** @type {Locator} */ locator) =>
  locator.evaluate((el) => {
    for (let at = el; at; at = at.parentElement) {
      const { backgroundColor } = getComputedStyle(at);
      if (backgroundColor !== 'rgba(0, 0, 0, 0)') return backgroundColor;
    }
    return undefined;
  });

/** Checks the styles named in `expected`, and says whose they are. */
export const assertStyles = async (what, /** @type {Locator} */ locator, expected) => {
  assert.deepEqual(await styles(locator, ...Object.keys(expected)), expected, what);
};
