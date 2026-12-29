// Opens the screens of `screens.mjs` in a build of the app-screens page and
// takes what the comparison looks at: a picture, and the list of elements
// with their place, their computed style, their name and their role.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { chromium } from 'playwright-core';
import { answerPictures } from './mockPictures.mjs';

export const THEMES = ['light', 'dark'];
export const HEIGHTS = { 390: 844, 820: 1180, 1440: 900 };

/** The computed styles that are compared: colors, type and what is painted. */
export const STYLES = [
  'color',
  'background-color',
  'background-image',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'border-top-width',
  'border-right-width',
  'border-bottom-width',
  'border-left-width',
  'border-top-style',
  'border-bottom-style',
  'border-top-left-radius',
  'border-bottom-right-radius',
  'outline-color',
  'outline-style',
  'outline-width',
  'box-shadow',
  'opacity',
  'filter',
  'fill',
  'stroke',
  'cursor',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-feature-settings',
  'font-variation-settings',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-decoration-line',
  'text-transform',
  'text-overflow',
  'white-space-collapse',
];
/** Read to know what is drawn at all, and not compared. */
const DRAWN = ['visibility', 'overflow-x', 'overflow-y'];

/**
 * A browser with a profile of its own, in which screens follow one another,
 * one at a time. A profile keeps the compiled code of the builds, which a
 * window without one would compile again for every screen; what a screen
 * stored is cleared after it.
 */
export const openBrowser = async ({ args = [], ...options } = {}) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dirac-screens-'));
  const context = await chromium.launchPersistentContext(profile, {
    headless: true,
    viewport: { width: 1440, height: HEIGHTS[1440] },
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light',
    reducedMotion: 'no-preference',
    ...options,
    // Scroll bars take room, and are part of how the app looks.
    ignoreDefaultArgs: ['--hide-scrollbars'],
    args: [
      '--disable-lcd-text',
      '--force-color-profile=srgb',
      // A part that is drawn again over what was there has other edges than
      // one drawn once, by a shade, depending on what was drawn before.
      '--disable-partial-raster',
      // Compiled code is kept from the first load on, not from the third. The
      // rest is Playwright's own, which this would replace: there is a mouse.
      '--blink-settings=v8CacheOptions=4,primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
      // Nothing reaches the network, not even the browser's own requests.
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost',
      ...args,
    ],
  });
  return {
    context,
    close: async () => {
      await context.close();
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    },
  };
};

const controls =
  'button, a[href], input, textarea, select, [contenteditable="true"], ' +
  '[role="button"], [role="menuitem"], [role="option"], [role="tab"], [role="switch"], ' +
  '[role="checkbox"], [role="radio"], [tabindex="0"]';

/** What a screen's steps work with: each waits until the page is still again. */
export class App {
  /** `patience`: how long a control may take to come, in milliseconds. */
  constructor(page, patience = 3000) {
    this.page = page;
    this.patience = patience;
  }

  /** Waits until nothing changes any more. */
  async still(options) {
    const settle = async (given) => {
      const { moving, mouse } = await this.page.evaluate(
        async (how) => ({
          moving: await window.stillPage.settle(how),
          mouse: window.stillPage.mouse(),
        }),
        given
      );
      if (moving) throw new Error(`the page never came to rest: ${moving}`);
      return mouse;
    };
    const mouse = await settle(options);
    if (!mouse) return;
    // What came under the mouse, or went from under it, is told to the page a
    // moment later, when the browser has the time: here it is told now.
    await this.page.mouse.move(mouse[0], mouse[1]);
    await settle({ quiet: 1 });
  }

  /** A control by its accessible name, or what a locator or selector finds. */
  find(what, role = 'button') {
    if (what instanceof RegExp) return this.page.getByRole(role, { name: what }).first();
    if (typeof what !== 'string') return what;
    if (/^(css|xpath|text)=|^\[/.test(what)) return this.page.locator(what).first();
    return this.page.getByRole(role, { name: what, exact: true }).first();
  }

  /** Moves the mouse there first: what that shows is there before the press. */
  async press(what, role) {
    await this.hover(what, role);
    await this.find(what, role).click({ timeout: this.patience });
    await this.still();
  }

  async pressRight(what, role) {
    await this.hover(what, role);
    await this.find(what, role).click({ button: 'right', timeout: this.patience });
    await this.still();
  }

  async hover(what, role) {
    await this.find(what, role).hover({ timeout: this.patience });
    await this.still();
  }

  async focus(what, role) {
    // As with the keyboard, so that the focus shows.
    await this.page.keyboard.press('Shift');
    await this.find(what, role).focus({ timeout: this.patience });
    await this.still();
  }

  async write(what, text, role = 'textbox') {
    await this.find(what, role).fill(text, { timeout: this.patience });
    await this.still();
  }

  async key(name) {
    await this.page.keyboard.press(name);
    await this.still();
  }

  async type(text) {
    await this.page.keyboard.type(text);
    await this.still();
  }

  /**
   * Lets time pass, for what comes by itself after a while: a banner, the last
   * of several tries. What a step waits for the browser itself takes part in.
   */
  async pass(ms) {
    for (let passed = 0; passed < ms; passed += 1000) {
      // eslint-disable-next-line no-await-in-loop
      await this.page.evaluate(() => window.stillPage.pass(1000));
    }
    await this.still();
  }

  /** The control of an open menu, which stands after what it covers. */
  item(name) {
    return this.page.getByRole('button', { name, exact: typeof name === 'string' }).last();
  }

  /** The element that shows exactly this text. */
  text(shown) {
    return this.page.getByText(shown, { exact: true }).first();
  }

  /** Scrolls what the element that a selector finds stands in. */
  async scroll(selector, by) {
    await this.page
      .locator(selector)
      .first()
      .evaluate((element, distance) => {
        let area = element.parentElement;
        while (area && !/auto|scroll/.test(getComputedStyle(area).overflowY)) {
          area = area.parentElement;
        }
        area?.scrollBy(0, distance);
      }, by);
    await this.still();
  }

  /** Picks a file in the browser's dialog that a control opens. */
  async attach(what, { name, type, content }) {
    const [chooser] = await Promise.all([
      this.page.waitForEvent('filechooser', { timeout: this.patience }),
      this.find(what).click({ timeout: this.patience }),
    ]);
    await chooser.setFiles({ name, mimeType: type, buffer: Buffer.from(content) });
    await this.still();
  }

  /** Goes back, as with the browser's button. */
  async back() {
    await this.page.evaluate(
      () =>
        new Promise((resolve) => {
          window.addEventListener('popstate', () => resolve(), { once: true });
          window.history.back();
        })
    );
    await this.still();
  }

  get width() {
    return this.page.viewportSize().width;
  }

  /** Whether the pages of the app stand beside one another here. */
  get wide() {
    return this.width > 750;
  }

  /** Whether there is room for all three columns. */
  get desktop() {
    return this.width > 1124;
  }
}

/** The states of a control that are compared with its name and role. */
const AX_STATES = new Set([
  'disabled',
  'checked',
  'expanded',
  'pressed',
  'selected',
  'level',
  'modal',
  'hasPopup',
  'invalid',
  'required',
  'readonly',
]);
const UNNAMED = { role: '', name: '', description: '', states: '' };

/** What assistive technology is told of each node: name, role and states. */
const readNames = async (cdp) => {
  const tree = await cdp.send('Accessibility.getFullAXTree');
  const named = new Map();
  for (const node of tree.nodes) {
    if (!node.ignored && node.backendDOMNodeId !== undefined) {
      const states = (node.properties ?? [])
        .filter(({ name }) => AX_STATES.has(name))
        .map(({ name, value }) => [name, value.value])
        .filter(([, value]) => value !== false && value !== 'false' && value !== undefined);
      if (node.value?.value) states.push(['value', node.value.value]);
      named.set(node.backendDOMNodeId, {
        role: node.role?.value ?? '',
        name: node.name?.value ?? '',
        description: node.description?.value ?? '',
        states: states.map(([name, value]) => `${name}: ${value}`).join(', '),
      });
    }
  }
  return named;
};

/** The part of a box (`[x, y, width, height]`) that lies in another. */
const within = (box, area) => {
  if (!area) return box;
  const [left, top] = [Math.max(box[0], area[0]), Math.max(box[1], area[1])];
  const right = Math.min(box[0] + box[2], area[0] + area[2]);
  const bottom = Math.min(box[1] + box[3], area[1] + area[3]);
  return [left, top, Math.max(0, right - left), Math.max(0, bottom - top)];
};
const isEmpty = (box) => box[2] <= 0 || box[3] <= 0;
const contains = (area, box) =>
  box[0] >= area[0] - 0.5 &&
  box[1] >= area[1] - 0.5 &&
  box[0] + box[2] <= area[0] + area[2] + 0.5 &&
  box[1] + box[3] <= area[1] + area[3] + 0.5;
/** A surface smaller than this covers nothing worth leaving out. */
const COVERS = 200;

/**
 * Marks as unseen what an opaque surface painted later covers whole, such as
 * the room list of a phone behind the room. `clips` has the part of the page
 * each element can show in, `paints` when it is painted.
 */
const leaveOutCovered = (elements, clips, paints) => {
  const solid = [];
  const covers = [];
  elements.forEach((element, index) => {
    solid[index] =
      (solid[element.parent] ?? true) &&
      (element.tag === 'text' || element.styles[STYLES.indexOf('opacity')] === '1');
    const color = element.styles[STYLES.indexOf('background-color')];
    const opaque = /^(rgb|color)\((?!.*\/)/.test(color);
    if (!element.seen || element.tag === 'text' || !opaque || !solid[index]) return;
    const area = within(element.box, clips[index]);
    if (area[2] >= COVERS && area[3] >= COVERS) covers.push({ area, paint: paints[index] });
  });
  elements.forEach((element, index) => {
    if (!element.seen) return;
    // What is scrolled out of its area is covered if the area is.
    const shown = within(element.box, clips[index]);
    const place = isEmpty(shown) && clips[index] ? clips[index] : shown;
    if (isEmpty(place)) return;
    if (covers.some(({ area, paint }) => paint > paints[index] && contains(area, place))) {
      // eslint-disable-next-line no-param-reassign
      element.seen = false;
    }
  });
};

/** The elements of the page as the browser laid them out, with name and role. */
const readElements = async (cdp, names) => {
  const [snapshot, named] = await Promise.all([
    cdp.send('DOMSnapshot.captureSnapshot', {
      computedStyles: [...STYLES, ...DRAWN],
      includePaintOrder: true,
    }),
    names,
  ]);
  const { strings } = snapshot;
  const [{ nodes, layout, textBoxes }] = snapshot.documents;
  const text = (index) => (index >= 0 ? strings[index] : '');
  const boxes = new Map();
  layout.nodeIndex.forEach((node, at) => {
    if (!boxes.has(node)) boxes.set(node, at);
  });
  // The lines a text is drawn in, each with its own place.
  const lines = new Map();
  textBoxes.layoutIndex.forEach((at, index) => {
    if (!lines.has(at)) lines.set(at, []);
    lines.get(at).push(textBoxes.bounds[index]);
  });
  const pseudo = new Map(
    (nodes.pseudoType?.index ?? []).map((node, at) => [node, text(nodes.pseudoType.value[at])])
  );
  const hiddenAbove = new Map();
  const elements = [];
  const cuts = [];
  const clips = [];
  const paints = [];
  const indexOf = new Map();
  for (let node = 0; node < nodes.nodeName.length; node += 1) {
    const above = nodes.parentIndex[node];
    let hidden = hiddenAbove.get(above) ?? false;
    const at = boxes.get(node);
    if (at === undefined || layout.styles[at].length === 0) {
      hiddenAbove.set(node, hidden);
      // The document, which has no styles, and what has no box (`display:
      // contents`): what is in it hangs on the one above.
      indexOf.set(node, indexOf.get(above) ?? -1);
      continue;
    }
    const isText = nodes.nodeType[node] === 3;
    const styles = layout.styles[at].map(text);
    if (!isText && Number(styles[STYLES.indexOf('opacity')]) === 0) hidden = true;
    hiddenAbove.set(node, hidden);
    const seen = !hidden && styles[STYLES.length] === 'visible';
    const [x, y, width, height] = layout.bounds[at];
    const attributes = nodes.attributes[node] ?? [];
    const attribute = (name) => {
      for (let one = 0; one < attributes.length; one += 2) {
        if (text(attributes[one]) === name) return text(attributes[one + 1]);
      }
      return '';
    };
    const parent = indexOf.get(above) ?? -1;
    indexOf.set(node, elements.length);
    // An element cuts off what it holds, not itself.
    clips.push(cuts[parent] ? within(elements[parent].box, clips[parent]) : clips[parent]);
    cuts.push(styles.slice(STYLES.length + 1).some((overflow) => overflow !== 'visible'));
    paints.push(layout.paintOrders[at]);
    elements.push({
      parent,
      seen,
      tag: isText ? 'text' : pseudo.get(node) ?? text(nodes.nodeName[node]).toLowerCase(),
      id: isText ? '' : attribute('data-testid') || attribute('data-message-id'),
      text: isText ? text(layout.text[at]) : '',
      box: [x, y, width, height],
      lines: isText ? lines.get(at) ?? [] : [],
      styles: styles.slice(0, STYLES.length),
      ...(named.get(nodes.backendNodeId[node]) ?? UNNAMED),
    });
  }
  leaveOutCovered(elements, clips, paints);
  return elements;
};

const take = async (cdp, names) => {
  const [elements, { data }] = await Promise.all([
    readElements(cdp, names),
    cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true }),
  ]);
  return { elements, picture: Buffer.from(data, 'base64') };
};

/** Rows around a control, which the pointer is on too when it is on the control. */
const around = `:has(> :is(${controls})), :has(> * > :is(${controls}))`;

/** Shows every control of the page as if the pointer or the focus were on it. */
const force = async (cdp, states, selector) => {
  const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector });
  await Promise.all(
    nodeIds.map((nodeId) =>
      cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: states })
    )
  );
};

/**
 * Takes one screen of one build at one width: as it is, in each of its
 * states, and if `sweep` once with every control hovered and once focused. A
 * state that could not be reached says why (`failed`) instead of what it
 * looks like.
 */
export const takeScreen = async (browser, { origin, build, width, screen, sweep = false }) => {
  const { context } = browser;
  /** The shots by state and theme (`menu/dark`); the screen itself is the state ''. */
  const shots = new Map();
  const problems = [];
  await context.addCookies([{ name: 'screens-build', value: build, url: origin }]);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  page.on('pageerror', (error) => problems.push(`error: ${error.message}`));
  try {
    await page.setViewportSize({ width, height: HEIGHTS[width] ?? 900 });
    await answerPictures(cdp);
    const query = new URLSearchParams();
    if (screen.with) query.set('with', screen.with.join(','));
    if (screen.settings) query.set('settings', JSON.stringify(screen.settings));
    await page.goto(`${origin}/tests/app-screens.html?${query}#${screen.path}`);
    const app = new App(page);
    // Each state in both themes, which take turns in being the first one.
    let themes = THEMES;
    const both = async (name) => {
      const names = readNames(cdp);
      shots.set(`${name}/${themes[0]}`, await take(cdp, names));
      await page.emulateMedia({ colorScheme: themes[1] });
      await app.still({ quiet: 2 });
      shots.set(`${name}/${themes[1]}`, await take(cdp, names));
      themes = [themes[1], themes[0]];
    };
    let reached = '';
    try {
      await app.still();
      if (screen.open) await screen.open(app);
      await both('');
      if (sweep && screen.sweep !== false) {
        reached = 'all hovered';
        await cdp.send('DOM.enable');
        await cdp.send('CSS.enable');
        await force(cdp, ['hover'], `${controls}, ${around}`);
        await app.still({ quiet: 2 });
        await both(reached);
        reached = 'all focused';
        await force(cdp, [], around);
        await force(cdp, ['focus', 'focus-visible'], controls);
        await app.still({ quiet: 2 });
        await both(reached);
        // Nothing is forced any longer.
        await cdp.send('CSS.disable');
        await cdp.send('DOM.disable');
      }
      for (const [name, act] of Object.entries(screen.states ?? {})) {
        reached = name;
        // eslint-disable-next-line no-await-in-loop
        const there = await act(app);
        // A state that this width does not have says so.
        // eslint-disable-next-line no-await-in-loop
        if (there !== false) await both(name);
      }
    } catch (error) {
      const message = stripVTControlCharacters(error.message);
      const [, sought] = message.match(/waiting for (.*)/) ?? [];
      const why = sought ? `there is no ${sought}` : message.split('\n')[0];
      THEMES.forEach((theme) => shots.set(`${reached}/${theme}`, { failed: why }));
    }
    const unhandled = await page.evaluate(() => window.mockBackend.unhandled()).catch(() => []);
    problems.push(...unhandled.map((what) => `not played by the mock world: ${what}`));
    return { shots, problems };
  } finally {
    // Nothing of this screen may show in the next one.
    await page.goto('about:blank').catch(() => undefined);
    await cdp.send('Storage.clearDataForOrigin', {
      origin,
      storageTypes: 'indexeddb,local_storage,cache_storage,service_workers',
    });
    await page.close();
  }
};
