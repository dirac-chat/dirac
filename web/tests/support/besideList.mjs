// What the suites of the mentions and the pins beside a room share: the list
// as it is seen, on the main view's page (`mainView.mjs`).
import assert from 'node:assert/strict';
import { eventually } from './mainView.mjs';

/** The names of the header's buttons; the pins' says how many there are. */
const BUTTONS = {
  'Pinned Messages': /^Pinned messages(, \d+)?$/,
  'Recent Mentions': /^Recent mentions$/,
  Members: /^Members$/,
};

export class BesideList {
  constructor(view, title) {
    this.view = view;
    this.page = view.page;
    this.title = title;
    this.column = view.page.getByRole('complementary', { name: title });
    this.rows = this.column.getByRole('article');
    this.scroller = this.column.getByTestId('beside-list');
    /** The button in the room's header. */
    this.toggle = view.page.getByRole('button', { name: BUTTONS[title] });
  }

  button(name) {
    return this.column.getByRole('button', { name, exact: true });
  }

  text(text) {
    return this.column.getByText(text, { exact: true });
  }

  /** The IDs of the rows, from top to bottom. */
  ids() {
    return this.rows.evaluateAll((rows) => rows.map((row) => row.dataset.besideRow));
  }

  async lists(...ids) {
    await eventually(() => this.ids(), ids, `the rows of ${this.title}`);
  }

  row(id) {
    return this.column.locator(`[data-beside-row="${id}"]`);
  }

  /** The row marked as the one the room is open at. */
  async marks(id) {
    await eventually(
      () =>
        this.column
          .locator('[aria-current="true"]')
          .evaluateAll((rows) => rows.map((row) => row.dataset.besideRow)),
      id === undefined ? [] : [id],
      'the row marked'
    );
  }

  /** The row that has the keyboard. */
  async focuses(id) {
    await eventually(
      () =>
        this.page.evaluate((row) => {
          const { activeElement } = document;
          const has = activeElement.closest('[data-beside-row]')?.dataset.besideRow;
          // Else what has it instead.
          return has ?? (row && activeElement.outerHTML.slice(0, 200));
        }, id),
      id,
      'the row with the keyboard'
    );
  }

  hasFocus() {
    return this.column.evaluate((column) => column.contains(document.activeElement));
  }

  async gone() {
    await this.column.waitFor({ state: 'detached' });
  }

  /** How far below the window's top a row stands. */
  async top(id) {
    return Math.round((await this.row(id).boundingBox()).y);
  }

  /** Turns the wheel over the list, and waits until it stands. */
  async scroll(by) {
    const top = () => this.scroller.evaluate((one) => one.scrollTop);
    const start = await top();
    await this.scroller.hover();
    await this.page.mouse.wheel(0, by);
    let last = start;
    await eventually(
      async () => {
        const before = last;
        await this.page.waitForTimeout(150);
        last = await top();
        return last !== start && last === before;
      },
      true,
      'the list was scrolled'
    );
  }

  /** Notes, frame by frame, the fewest rows that said something. */
  async watch() {
    await this.page.evaluate(() => {
      window.fewestSaid = Infinity;
      const look = () => {
        const said = Array.from(document.querySelectorAll('[data-beside-row][aria-label]'));
        window.fewestSaid = Math.min(window.fewestSaid, said.length);
        window.watching = requestAnimationFrame(look);
      };
      look();
    });
  }

  async neverFewerThan(count) {
    const fewest = await this.page.evaluate(() => {
      cancelAnimationFrame(window.watching);
      return window.fewestSaid;
    });
    assert.ok(fewest >= count, `at least ${count} rows all along, ${fewest} once`);
  }
}

/** A message with a raised number, and a page that cannot make the element for it. */
export const notDrawn = async (page) => {
  await page.evaluate(() => {
    const make = document.createElement.bind(document);
    document.createElement = (name, options) => {
      if (name === 'sup') throw new Error('No such element here');
      return make(name, options);
    };
  });
  const content = {
    msgtype: 'm.text',
    body: 'a2',
    format: 'org.matrix.custom.html',
    formatted_body: 'a<sup>2</sup>',
  };
  return { t: 'message', eventType: 'm.room.message', content };
};
export const NOT_DRAWN = "Couldn't display this message (m.room.message)";

/** Which of the header's buttons for the place beside the room is lit, one at most. */
export const lit = async (view, expected) => {
  const names = Object.keys(BUTTONS);
  await eventually(
    async () => {
      const on = await Promise.all(
        names.map((name) =>
          view.page.getByRole('button', { name: BUTTONS[name] }).getAttribute('aria-pressed')
        )
      );
      return names.filter((_, index) => on[index] === 'true');
    },
    expected === undefined ? [] : [expected],
    'the button lit'
  );
};
