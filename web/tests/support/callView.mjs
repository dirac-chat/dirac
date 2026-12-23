// What the suites of calls share: the whole app of the main view's suites with
// a call server (`callWorld.ts`) and a stand-in for the screen of a call
// (`fixtures/call-screen.html`), and what a person does and sees around a call.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { eventually, mainViewSuite } from './mainView.mjs';

export { eventually };

const screen = await readFile(new URL('../fixtures/call-screen.html', import.meta.url), 'utf8');

export const DECK = '!deck:example.org';
export const HARBOR = '!harbor:example.org';
export const GARDEN = '!garden:example.org';
export const ADA_CHAT = '!ada:example.org';
export const DOV_CHAT = '!dov:example.org';
export const ADA = '@ada:example.org';
export const BRAM = '@bram:example.org';
export const DOV = '@dov:example.org';

/** Rings that sound, notifications that show: written down instead. */
const listen = () => {
  window.tones = { sounding: 0, started: 0 };
  window.notified = [];
  const nothing = () => undefined;
  const node = () => {
    const made = {
      frequency: {},
      gain: { setValueAtTime: nothing, linearRampToValueAtTime: nothing },
      connect: () => made,
      start: nothing,
      stop: nothing,
    };
    return made;
  };
  function Silence() {
    window.tones.sounding += 1;
    window.tones.started += 1;
    return {
      state: 'running',
      currentTime: 0,
      destination: {},
      createOscillator: node,
      createGain: node,
      resume: async () => undefined,
      close: async () => {
        window.tones.sounding -= 1;
      },
    };
  }
  function Notified(title, options) {
    const shown = {
      title,
      body: options?.body,
      close: () => {
        window.notified = window.notified.filter((one) => one !== shown);
      },
    };
    window.notified.push(shown);
    return shown;
  }
  Notified.permission = 'granted';
  Notified.requestPermission = async () => 'granted';
  Object.assign(window, { AudioContext: Silence, Notification: Notified });
};

/** A person around one call: `view` is the open app. */
export class Caller {
  constructor(view) {
    this.view = view;
    this.page = view.page;
    /** The bar at the foot of the window, under the whole layout. */
    this.bar = view.page
      .locator('[data-testid="client-layout"] ~ div')
      .filter({ has: view.page.getByRole('button') })
      .filter({ hasNot: view.page.getByRole('alertdialog') });
    this.holder = view.page.locator('[data-call-embed-container]');
    this.ring = view.page.getByRole('alertdialog');
  }

  /** Changes the calls behind the app: `calls('inCall', DECK, [ADA])`. */
  calls(method, ...args) {
    return this.page.evaluate(({ name, given }) => window.calls[name](...given), {
      name: method,
      given: args,
    });
  }

  /** How the next calls go: see `fixtures/call-screen.html`. */
  plan(how) {
    return this.page.evaluate((plan) => {
      window.callPlan = plan;
    }, how);
  }

  frames() {
    return this.page.frames().filter((frame) => frame.url().includes('/element-call/index.html'));
  }

  /** Waits for the screen of the running call. */
  async screen() {
    await eventually(() => this.frames().length, 1, 'one call has a screen');
    const [frame] = this.frames();
    await frame.waitForFunction(() => window.callScreen !== undefined);
    return frame;
  }

  /** Reads or works the call's screen: `on((call) => call.leave())`. */
  async on(act, given) {
    const frame = await this.screen();
    return frame.evaluate(`(${act})(window.callScreen, ${JSON.stringify(given)})`);
  }

  /** What the microphone and the camera do, and whether the others are heard. */
  devices() {
    return this.on((call) => ({ ...call.devices, sound: call.audible().every(Boolean) }));
  }

  /** What the devices are in the end, and that they stay so. */
  async devicesAre(microphone, camera, sound, what) {
    const expected = { microphone, camera, sound };
    await eventually(() => this.devices(), expected, what);
    await this.page.waitForTimeout(150);
    assert.deepEqual(await this.devices(), expected, `${what}, and it stays`);
  }

  /** The names of the buttons that can be seen of those given. */
  async offered(...names) {
    const seen = await Promise.all(names.map((name) => this.view.inSight(this.view.button(name))));
    return names.filter((_, index) => seen[index]);
  }

  /** Starts, or joins, the call of the ordinary room that is open. */
  async start(name = 'Start Call') {
    await this.view.button(name).click();
    await this.joined();
  }

  /** Joins the call of the voice room that is open. */
  async join() {
    await this.view.button('Join').click();
    await this.joined();
  }

  /** The call runs, and its screen is there. */
  async joined() {
    await this.screen();
    await eventually(() => this.calls('running'), 1, 'the backend runs the call');
    await this.view.sees(this.view.button('End').first(), 'a way to end it');
  }

  /** No call runs, here or behind the app, and nothing shows one. */
  async over(what = 'the call is over') {
    await eventually(() => this.frames().length, 0, `${what}: its screen is gone`);
    await eventually(() => this.calls('running'), 0, `${what}: the backend has none`);
    await eventually(() => this.view.button('End').count(), 0, `${what}: no End`);
  }

  /** What tells one call from another, and one frame from the same loaded again. */
  mark() {
    return this.on((call) => call.loadedAt);
  }

  /** Whether the screen of the call is what is seen in the middle of its place. */
  shown() {
    return this.holder.evaluate((holder) => {
      const { left, top, width, height } = holder.getBoundingClientRect();
      if (getComputedStyle(holder).visibility === 'hidden' || height < 60) return false;
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      return hit?.tagName === 'IFRAME';
    });
  }

  async sees(shown, what) {
    await eventually(() => this.shown(), shown, what);
  }

  /** How many tones sound now, and how many began so far. */
  tones() {
    return this.page.evaluate(() => ({ ...window.tones }));
  }

  notified() {
    return this.page.evaluate(() => window.notified.map(({ title, body }) => `${title}: ${body}`));
  }
}

/** The main view's suite in a world with calls. Every check gets its `Caller` too. */
export const callSuite = (define) =>
  mainViewSuite((check) =>
    define((name, options, run) =>
      check(
        name,
        {
          query: '?calls',
          ...options,
          before: async ({ context }) => {
            await context.addInitScript(listen);
            await context.route('**/public/element-call/index.html**', (route) =>
              route.fulfill({ contentType: 'text/html', body: screen })
            );
            await options.first?.({ context });
          },
        },
        (view) => run(view, new Caller(view))
      )
    )
  );
