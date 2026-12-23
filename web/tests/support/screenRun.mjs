// Takes the screens of two builds and gathers what differs between them.

import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright-core';
import { serveBuilds } from './screenBuilds.mjs';
import { compareShots } from './screenDiff.mjs';
import { HEIGHTS, openBrowser, takeScreen } from './screenShots.mjs';
import { SCREENS } from './screens.mjs';

export const WIDTHS = Object.keys(HEIGHTS).map(Number);
/** The width at which screens are also taken with every control hovered and focused. */
const SWEEP_WIDTH = 1440;

/**
 * How to start the browser: `named` is a channel (`chrome`) or a path; left
 * out, the first installed one is taken.
 */
export const findBrowser = async (named) => {
  if (named && fs.existsSync(named)) return { executablePath: named };
  const channels = named ? [named] : ['msedge', 'chrome', 'chromium'];
  for (const channel of channels) {
    const options = channel === 'chromium' ? {} : { channel };
    try {
      // eslint-disable-next-line no-await-in-loop
      const browser = await chromium.launch({ headless: true, ...options });
      // eslint-disable-next-line no-await-in-loop
      await browser.close();
      return options;
    } catch {
      // The next one may be there.
    }
  }
  throw new Error(
    `No browser could be started (${channels.join(', ')}). ` +
      'SCREENS_BROWSER takes the name of a channel or the path of a Chromium.'
  );
};

/** The screens by name, at each of the widths they are taken at. */
export const planScreens = (names = [], widths = WIDTHS) => {
  const unknown = names.filter((name) => !SCREENS.some((screen) => screen.name === name));
  if (unknown.length > 0) {
    throw new Error(`No screen is called ${unknown.join(', ')}; --list names them all`);
  }
  return (
    widths
      .flatMap((width) =>
        SCREENS.filter(
          (screen) =>
            (names.length === 0 || names.includes(screen.name)) &&
            (!screen.widths || screen.widths.includes(width))
        ).map((screen) => {
          const sweep = Boolean(screen.sweep) && width === SWEEP_WIDTH;
          const states = Object.keys(screen.states ?? {}).length;
          return { screen, width, sweep, cost: 2 + states + (sweep ? 4 : 0) };
        })
      )
      // The long ones first, so that no browser is left with one at the end.
      .sort((one, other) => other.cost - one.cost)
  );
};

/** What differs between the shots two builds gave of one screen. */
const compareScreen = (before, after, { screen, width }) => {
  const found = [];
  const lost = { before: undefined, after: undefined };
  new Set([...before.shots.keys(), ...after.shots.keys()]).forEach((name) => {
    const [state, theme] = name.split('/');
    const place = { screen: screen.name, width, state, theme };
    const one = before.shots.get(name);
    const other = after.shots.get(name);
    if (one?.failed) lost.before = lost.before ?? state;
    if (other?.failed) lost.after = lost.after ?? state;
    if (!one || !other) {
      // After a state that was not reached come none: that one is told.
      if (lost[one ? 'after' : 'before'] !== undefined) return;
      const words = `is a state only ${one ? 'before' : 'after'} the change`;
      found.push({ ...place, difference: { kind: 'failed', key: words, words, boxes: [] } });
      return;
    }
    compareShots(one, other).forEach((difference) =>
      found.push({ ...place, difference, before: one.picture, after: other.picture })
    );
  });
  return found;
};

/**
 * Compares two builds, `folders.before` and `folders.after`, screen by
 * screen. Resolves to the differences with where each is, to what could not
 * be reached in either, and to how much was looked at.
 *
 * @param {{ before: string, after: string }} folders
 * @param {ReturnType<typeof planScreens>} plan
 * @param {{
 *   browser?: object,
 *   workers?: number,
 *   onScreen?: (job: object, done: number, all: number) => void,
 * }} [how]
 */
export const compareBuilds = async (folders, plan, how = {}) => {
  const { browser: options, workers, onScreen } = how;
  const { origin, close } = await serveBuilds(folders);
  const found = [];
  const problems = new Set();
  const failures = new Set();
  let shots = 0;
  /** The pictures that are not the same to the last pixel, whether told or not. */
  let redrawn = 0;
  let next = 0;
  let done = 0;
  const work = async () => {
    const browser = await openBrowser(options);
    try {
      while (next < plan.length) {
        const job = plan[next];
        next += 1;
        const { screen, width, sweep } = job;
        const taken = {};
        for (const build of ['before', 'after']) {
          // eslint-disable-next-line no-await-in-loop
          taken[build] = await takeScreen(browser, { origin, build, width, screen, sweep });
          shots += taken[build].shots.size;
          taken[build].problems.forEach((what) =>
            problems.add(`${screen.name} at ${width}, ${build}: ${what}`)
          );
        }
        // A state neither build reaches is compared by nobody: that is said.
        taken.before.shots.forEach(({ failed }, name) => {
          const other = taken.after.shots.get(name);
          if (failed && other?.failed) {
            const state = name.split('/')[0];
            failures.add(`${screen.name} at ${width}${state && `, ${state}`}: ${failed}`);
          }
        });
        taken.before.shots.forEach(({ picture }, name) => {
          const other = taken.after.shots.get(name)?.picture;
          if (picture && other && !picture.equals(other)) redrawn += 1;
        });
        found.push(...compareScreen(taken.before, taken.after, job));
        done += 1;
        onScreen?.(job, done, plan.length);
      }
    } finally {
      await browser.close();
    }
  };
  const count = Math.min(workers ?? os.availableParallelism() + 1, plan.length);
  try {
    await Promise.all(Array.from({ length: count }, work));
  } finally {
    await close();
  }
  return { found, problems: [...problems], failures: [...failures], shots, redrawn };
};

const ORDER = ['failed', 'gone', 'new', 'text', 'name', 'style', 'place', 'drawn'];

/** The same difference in several places as one, the most telling kinds first. */
export const groupDifferences = (found) => {
  const groups = new Map();
  found.forEach(({ difference, ...place }) => {
    const { key, kind, words, boxes } = difference;
    if (!groups.has(key)) groups.set(key, { kind, places: [] });
    groups.get(key).places.push({ ...place, words, boxes });
  });
  // In the order of `screens.mjs`, which has the main ones first, and the
  // largest width first; they come in the order the browsers were done.
  const names = SCREENS.map(({ name }) => name);
  const placeKey = ({ screen, width, state, theme }) =>
    [String(names.indexOf(screen)).padStart(4), 9999 - width, state, theme].join();
  return [...groups.values()]
    .map(({ kind, places }) => {
      places.sort((one, other) => (placeKey(one) < placeKey(other) ? -1 : 1));
      return { kind, words: places[0].words, places };
    })
    .sort(
      (one, other) =>
        ORDER.indexOf(one.kind) - ORDER.indexOf(other.kind) ||
        other.places.length - one.places.length ||
        (one.words < other.words ? -1 : 1)
    );
};

/** Where a difference is, a line for each screen. */
export const placesInWords = (places) => {
  const screens = new Map();
  places.forEach(({ screen, width, state, theme }) => {
    if (!screens.has(screen)) {
      screens.set(screen, { widths: new Set(), states: new Set(), themes: new Set() });
    }
    const all = screens.get(screen);
    all.widths.add(width);
    all.themes.add(theme);
    all.states.add(state || 'as opened');
  });
  return Array.from(screens, ([screen, { widths, states, themes }]) => {
    const sizes = [...widths].sort((one, other) => one - other).join(', ');
    return `${screen}: ${[...states].join(', ')}; ${sizes} px; ${[...themes].sort().join(', ')}`;
  });
};
