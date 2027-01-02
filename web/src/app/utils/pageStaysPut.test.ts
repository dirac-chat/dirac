import assert from 'node:assert/strict';
import test from 'node:test';

import { fitsInPlace, keepPageInPlace } from './pageStaysPut';

test('the page goes back only where what is typed into then shows', () => {
  // Nothing has the focus.
  assert.equal(fitsInPlace(undefined, 400, 500), true);
  // The composer stands above the keyboard.
  assert.equal(fitsInPlace({ top: 440, bottom: 480 }, 0, 500), true);
  // WebKit scrolled by 300 px to a field the keyboard covers otherwise.
  assert.equal(fitsInPlace({ top: 400, bottom: 440 }, 300, 500), false);
  assert.equal(fitsInPlace({ top: 100, bottom: 140 }, 300, 500), true);
  // Taller than the space above the keyboard: it never fits.
  assert.equal(fitsInPlace({ top: -200, bottom: 700 }, 0, 500), true);
});

/** A window of 1000 px whose lower part a keyboard covers. */
const fakeWindow = (device = 'iPhone') => {
  const listeners: Record<string, (() => void)[]> = {};
  const on = (from: string) => (name: string, act: () => void) => {
    (listeners[from + name] ??= []).push(act);
  };
  const off = (from: string) => (name: string, act: () => void) => {
    listeners[from + name] = (listeners[from + name] ?? []).filter((one) => one !== act);
  };
  const style = new Map<string, string>();
  const marks = new Set<string>();
  const viewport = { content: 'width=device-width, interactive-widget=resizes-content' };
  const view = {
    height: 1000,
    scale: 1,
    offsetTop: 0,
    addEventListener: on('view '),
    removeEventListener: off('view '),
  };
  const win = {
    innerWidth: 800,
    navigator: { userAgent: `Mozilla/5.0 (${device}; CPU OS 26_0 like Mac OS X)` },
    MutationObserver: class {
      private act: () => void;

      constructor(act: () => void) {
        this.act = act;
      }

      observe() {
        on('page')(' changed', this.act);
      }

      disconnect() {
        off('page')(' changed', this.act);
      }
    },
    scrollX: 0,
    scrollY: 0,
    visualViewport: view,
    document: {
      body: {},
      activeElement: undefined as unknown,
      getSelection: () => null,
      addEventListener: on('document '),
      removeEventListener: off('document '),
      querySelector: () => viewport,
      documentElement: {
        clientHeight: 1000,
        style: {
          setProperty: (name: string, value: string) => style.set(name, value),
          removeProperty: (name: string) => style.delete(name),
        },
        toggleAttribute: (name: string, set: boolean) =>
          set ? marks.add(name) : marks.delete(name),
        removeAttribute: (name: string) => marks.delete(name),
      },
    },
    scrollTo: (x: number, y: number) => {
      win.scrollX = x;
      win.scrollY = y;
    },
    addEventListener: on(''),
    removeEventListener: off(''),
  };
  const field = {
    isContentEditable: false,
    tagName: 'INPUT',
    // It stands on what is left of the window, unless it takes no notice.
    follows: true,
    shown: [] as unknown[],
    scrollIntoView: (how: unknown) => field.shown.push(how),
    getBoundingClientRect: () => {
      const cover = field.follows ? parseFloat(style.get('--keyboard-cover') ?? '0') : 0;
      const bottom = 1000 - cover - win.scrollY;
      return { top: bottom - 40, bottom };
    },
  };
  win.document.activeElement = field;
  const say = (event: string) => [...(listeners[event] ?? [])].forEach((act) => act());
  return { win, view, field, style, marks, viewport, say, listeners };
};

test('the page makes room for the keyboard and stays in its place', () => {
  const { win, view, style, viewport, say, listeners } = fakeWindow();
  const stop = keepPageInPlace(win as unknown as typeof window);
  assert.equal(viewport.content, 'width=device-width');

  // WebKit scrolls to the field as the keyboard comes.
  view.height = 600;
  win.scrollY = 400;
  say('view resize');
  assert.equal(style.get('--keyboard-cover'), '400px');
  assert.equal(win.scrollY, 0);

  // And again at a key.
  win.scrollY = 6;
  say('scroll');
  assert.equal(win.scrollY, 0);

  view.height = 1000;
  say('view resize');
  assert.equal(style.get('--keyboard-cover'), '0px');

  stop();
  assert.equal(Object.values(listeners).flat().length, 0);
});

test('a field that would be covered in place keeps the scroll that shows it', () => {
  const { win, view, field, say } = fakeWindow();
  keepPageInPlace(win as unknown as typeof window);
  field.follows = false;
  view.height = 600;
  win.scrollY = 400;
  say('view resize');
  assert.equal(win.scrollY, 400);
  say('scroll');
  assert.equal(win.scrollY, 400);
  // The field makes room after all.
  field.follows = true;
  say('document selectionchange');
  assert.equal(win.scrollY, 0);
  field.follows = false;
  win.scrollY = 400;
  // The keyboard goes, and the page goes back.
  view.height = 1000;
  say('view resize');
  assert.equal(win.scrollY, 0);
});

test('a page the user zoomed into is left where it is', () => {
  const { win, view, style, say } = fakeWindow();
  keepPageInPlace(win as unknown as typeof window);
  view.scale = 2;
  view.height = 500;
  win.scrollY = 120;
  say('view resize');
  say('scroll');
  assert.equal(win.scrollY, 120);
  assert.equal(style.get('--keyboard-cover'), undefined);
});

test('the bar of an attached keyboard moves the message field alone', () => {
  const { win, view, style, say } = fakeWindow();
  keepPageInPlace(win as unknown as typeof window);
  view.height = 932;
  say('view resize');
  assert.equal(style.get('--keyboard-cover'), '0px');
  assert.equal(style.get('--bar-cover'), '72px');
  // The keyboard on the screen is called up instead.
  view.height = 500;
  say('view resize');
  assert.equal(style.get('--keyboard-cover'), '500px');
  assert.equal(style.get('--bar-cover'), '0px');
  view.height = 1000;
  say('view resize');
  assert.equal(style.get('--keyboard-cover'), '0px');
  assert.equal(style.get('--bar-cover'), '0px');
});

test('the bar is still there once the device is turned, until the field is left', async () => {
  const { win, view, style, say } = fakeWindow();
  const root = win.document.documentElement;
  keepPageInPlace(win as unknown as typeof window);
  const turn = (width: number, height: number, shown = height) => {
    win.innerWidth = width;
    root.clientHeight = height;
    view.height = shown;
    say('resize');
    say('view resize');
  };
  view.height = 932;
  say('view resize');
  assert.equal(style.get('--bar-cover'), '72px');
  // First what WebKit says while it turns, then that nothing is covered.
  turn(1000, 800, 732);
  turn(1000, 800);
  assert.equal(style.get('--bar-cover'), '72px');
  turn(800, 1000);
  assert.equal(style.get('--bar-cover'), '72px');

  // A keyboard on the screen in its place.
  view.height = 600;
  say('view resize');
  assert.equal(style.get('--bar-cover'), '0px');
  assert.equal(style.get('--keyboard-cover'), '400px');
  view.height = 932;
  say('view resize');
  turn(1000, 800);

  win.document.activeElement = win.document.body;
  say('document focusout');
  await new Promise((resolve) => {
    setTimeout(resolve, 5);
  });
  assert.equal(style.get('--bar-cover'), '0px');
});

test('the bar is kept through a turn in which WebKit takes half the page for covered', () => {
  const { win, view, style, say } = fakeWindow();
  const root = win.document.documentElement;
  keepPageInPlace(win as unknown as typeof window);
  win.innerWidth = 1000;
  root.clientHeight = 800;
  view.height = 732;
  say('resize');
  assert.equal(style.get('--bar-cover'), '72px');
  win.innerWidth = 800;
  root.clientHeight = 1000;
  say('resize');
  view.height = 1000;
  say('view resize');
  assert.equal(style.get('--bar-cover'), '72px');
  assert.equal(style.get('--keyboard-cover'), '0px');
});

test('a field that the keyboard would cover in a dialog is brought to where it shows', () => {
  const { win, view, field, say } = fakeWindow();
  const { shown } = field;
  keepPageInPlace(win as unknown as typeof window);
  // The message box makes room by itself.
  view.height = 600;
  say('view resize');
  assert.deepEqual(shown, []);
  view.height = 1000;
  say('view resize');
  field.follows = false;
  view.height = 600;
  say('view resize');
  assert.deepEqual(shown, [{ block: 'nearest' }]);
  // Not again and again, and not as the keyboard goes.
  say('view resize');
  view.height = 1000;
  say('view resize');
  assert.equal(shown.length, 1);
  // A dialog's frame or a button is no field.
  field.tagName = 'BUTTON';
  view.height = 600;
  say('view resize');
  assert.equal(shown.length, 1);
});

/** Turned with the bar there: WebKit says that nothing is covered any more. */
const turnWithBar = (device?: string) => {
  const fake = fakeWindow(device);
  const { win, view, say } = fake;
  const stop = keepPageInPlace(win as unknown as typeof window);
  view.height = 932;
  say('view resize');
  win.innerWidth = 1000;
  win.document.documentElement.clientHeight = 800;
  view.height = 800;
  say('resize');
  return { ...fake, stop };
};

test('a kept bar goes with its field, of which WebKit tells nothing', () => {
  const { win, style, say, listeners, stop } = turnWithBar();
  assert.equal(style.get('--bar-cover'), '72px');
  say('page changed');
  assert.equal(style.get('--bar-cover'), '72px');
  win.document.activeElement = win.document.body;
  say('page changed');
  assert.equal(style.get('--bar-cover'), '0px');
  // The page is looked at only for as long as a bar is kept.
  assert.equal(listeners['page changed'].length, 0);
  stop();

  const left = turnWithBar();
  assert.equal(left.listeners['page changed'].length, 1);
  left.stop();
  assert.equal(Object.values(left.listeners).flat().length, 0);
});

test('an iPad whose window gets another size stands clear of the bar', () => {
  ['iPad', 'Macintosh'].forEach((device) => {
    const { style, stop } = turnWithBar(device);
    assert.equal(style.get('--bar-cover'), '0px', device);
    stop();
  });
});

test('a bar that goes without a turn is gone', () => {
  const { win, view, style, say } = fakeWindow();
  keepPageInPlace(win as unknown as typeof window);
  view.height = 932;
  say('view resize');
  view.height = 1000;
  say('view resize');
  assert.equal(style.get('--bar-cover'), '0px');
});

test('what is left above the keyboard of a phone on its side is marked as short', () => {
  const { win, view, marks, say } = fakeWindow();
  const stop = keepPageInPlace(win as unknown as typeof window);
  view.height = 500;
  say('view resize');
  assert.deepEqual([...marks], []);
  view.height = 142;
  say('view resize');
  assert.deepEqual([...marks], ['data-short']);
  view.height = 1000;
  say('view resize');
  assert.deepEqual([...marks], []);
  view.height = 142;
  say('view resize');
  stop();
  assert.deepEqual([...marks], []);
});
