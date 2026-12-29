// Finding a room in the main view: what the search offers before and while
// something is typed, the kinds a prefix names, the keyboard, where a pick
// goes, how it opens and closes, on a computer and on a phone, and rooms that
// change while it is open. The whole app on the mock backend.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const TRAIL = '!trail:example.org';
/** Every room and direct chat, the one written in last first. */
const LATEST = [
  'Harbor Plans',
  'Garden Club 2',
  'Ada Quill @ada example.org',
  'Trail Notes',
  'Ledger 4',
  'Looms Makers Guild',
  'Kilns — Crafts Makers Guild',
  'Dov Ashby @dov example.org',
  'Attic',
  'Notices',
];

/** The search, and what a person sees of it. */
class Finder {
  constructor(view) {
    this.view = view;
    this.page = view.page;
    this.box = view.page.getByPlaceholder('Search rooms, direct chats and spaces by name');
    this.rows = view.page.locator('button[data-room-id]');
  }

  async open() {
    await this.page.keyboard.press('ControlOrMeta+k');
    await this.box.waitFor();
    await eventually(() => this.focused(), true, 'the search has the focus');
  }

  focused() {
    return this.box.evaluate((box) => box === document.activeElement);
  }

  async closed() {
    await this.box.waitFor({ state: 'detached' });
  }

  /** The rows from top to bottom, without the letters of a picture. */
  offered() {
    return this.rows.evaluateAll((rows) =>
      rows.map((row) => {
        const lines = row.innerText
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== '');
        if (lines.length > 1 && lines[1].startsWith(lines[0])) lines.shift();
        return lines.join(' ');
      })
    );
  }

  /** The names of the rows that are marked. */
  marked() {
    return this.rows.evaluateAll((rows) =>
      rows.flatMap((row, index) => (row.getAttribute('aria-pressed') === 'true' ? [index] : []))
    );
  }

  async offers(expected, what = 'the rooms offered') {
    await eventually(() => this.offered(), expected, what);
  }

  /** Types this in place of what is there, and waits for these rows. */
  async finds(typed, expected) {
    await this.box.fill(typed);
    await this.offers(expected, `found for "${typed}"`);
  }
}

await mainViewSuite((define) => {
  const check = (name, options, run) =>
    define(name, options, async (view) => {
      await view.button('Find a room').waitFor();
      await view.sees(view.button('Find a room'));
      await run(new Finder(view), view);
    });

  check('before anything is typed the latest rooms are offered', {}, async (find, { page }) => {
    await find.open();
    await find.offers(LATEST);
    assert.deepEqual(await find.marked(), [0]);
    // No more than twenty, the latest first.
    const now = await page.evaluate(() => window.world.now);
    for (let index = 0; index < 15; index += 1) {
      await find.view.world('addRoom', {
        roomId: `!shelf${index}:example.org`,
        name: `Shelf ${index}`,
        recencyTs: now + index,
      });
    }
    await find.offers([
      ...Array.from({ length: 15 }, (_, index) => `Shelf ${14 - index}`),
      ...LATEST.slice(0, 5),
    ]);
    await find.finds('shelf 1', [
      'Shelf 1',
      ...Array.from({ length: 5 }, (_, index) => `Shelf ${10 + index}`),
    ]);
  });

  check('a prefix names the kind of room', {}, async (find, { over }) => {
    await find.open();
    const isRoom = (row) => !row.includes('@');
    await find.finds('#', LATEST.filter(isRoom));
    await find.finds('@', ['Ada Quill @ada example.org', 'Dov Ashby @dov example.org']);
    await find.finds('*', ['Makers Guild', 'Crafts Makers Guild']);
    await find.finds('*c', ['Crafts Makers Guild']);
    await find.finds('#a', ['Attic', 'Garden Club 2', 'Harbor Plans', 'Trail Notes']);
    await find.finds('@a', ['Ada Quill @ada example.org', 'Dov Ashby @dov example.org']);
    // Without a prefix all kinds are searched, the spaces too.
    await find.finds('craft', ['Crafts Makers Guild']);
    await find.finds('#craft', []);
    await over.getByText('No matches found', { exact: true }).waitFor();
  });

  check(
    'a room is found by its name, a direct chat also by its user',
    {},
    async (find, { over }) => {
      await find.open();
      // A word that starts with it first, then the shorter name.
      await find.finds('n', [
        'Notices',
        'Trail Notes',
        'Kilns — Crafts Makers Guild',
        'Garden Club 2',
        'Harbor Plans',
      ]);
      await find.finds('ADA', ['Ada Quill @ada example.org']);
      await find.finds('harbor pl', ['Harbor Plans']);
      await find.finds('  trail  ', ['Trail Notes']);
      await find.view.world('change', '!dov:example.org', { name: 'Evenings' });
      await find.finds('dov', ['Evenings @dov example.org']);
      // Not by the server, and not by what stands beside the name.
      await find.finds('example.org', []);
      await find.finds('makers', ['Makers Guild']);
      await find.finds('nowhere', []);
      await over.getByText('No matches found', { exact: true }).waitFor();
      await find.finds(
        '',
        ['Harbor Plans', 'Garden Club 2', 'Ada Quill @ada example.org'].concat(
          LATEST.slice(3, 7),
          'Evenings @dov example.org',
          LATEST.slice(8)
        )
      );
    }
  );

  check('what matches is marked in the names', {}, async (find) => {
    await find.open();
    const marks = (index) =>
      find.rows.nth(index).evaluate((row) =>
        Array.from(row.querySelectorAll('span')).flatMap((one) => {
          const { backgroundColor } = getComputedStyle(one);
          return backgroundColor === 'rgb(255, 255, 0)' ? [one.innerText] : [];
        })
      );
    await find.finds('ada', ['Ada Quill @ada example.org']);
    assert.deepEqual(await marks(0), ['Ada', 'ada']);
    await find.finds('trail no', ['Trail Notes']);
    assert.deepEqual(await marks(0), ['Trail', 'No'], 'word by word');
  });

  check('the arrows go round the rows, and Return opens the marked one', {}, async (find, view) => {
    const { page } = view;
    await find.open();
    await find.offers(LATEST);
    const press = async (key, expected) => {
      await page.keyboard.press(key);
      await eventually(() => find.marked(), [expected], key);
    };
    await press('ArrowDown', 1);
    await press('ArrowDown', 2);
    await press('ArrowUp', 1);
    await press('ArrowUp', 0);
    await press('ArrowUp', LATEST.length - 1);
    const foot = await view.over.getByText('Start with # for rooms').boundingBox();
    await eventually(
      async () => {
        const { y, height } = await find.rows.last().boundingBox();
        return y + height <= foot.y;
      },
      true,
      'the marked row is scrolled to'
    );
    await press('ArrowDown', 0);
    await press('ArrowDown', 1);
    // Another query starts at its first row.
    await find.finds('trail', ['Trail Notes']);
    assert.deepEqual(await find.marked(), [0]);
    assert.equal(await find.focused(), true);
    await page.keyboard.press('Enter');
    await find.closed();
    await eventually(() => view.title.innerText(), 'Trail Notes');
    assert.ok(page.url().endsWith(`#/home/${encodeURIComponent(TRAIL)}`), page.url());
  });

  check('Return with nothing found opens nothing', {}, async (find, { page }) => {
    await find.open();
    const before = page.url();
    await find.finds('nowhere', []);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(100);
    assert.equal(page.url(), before);
    assert.equal(await find.box.count(), 1);
    // The room that is still marked is no direct chat, so it is not opened as one.
    await find.finds('#harbor', ['Harbor Plans']);
    await find.box.evaluate((/** @type {HTMLInputElement} */ box) => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      set.call(box, '@harbor');
      box.dispatchEvent(new Event('input', { bubbles: true }));
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await find.offers([]);
    assert.equal(page.url(), before);
    // Typed and sent in one go, it opens what was typed.
    await find.box.fill('ada');
    await page.keyboard.press('Enter');
    await find.closed();
    await eventually(() => page.url().endsWith('/home/!ada%3Aexample.org'), true, 'the chat');
  });

  check('Return waits for the search of what was typed', {}, async (find, { page }) => {
    /** Types this, presses the keys while the search for it still runs, and types on. */
    const typeAndPress = (typed, keys, typedOn) =>
      find.box.evaluate(
        (/** @type {HTMLInputElement} */ box, [text, pressed, next]) => {
          const now = performance.now.bind(performance);
          let late = 0;
          // Every look at the clock finds the search's turn over: the rest comes later.
          performance.now = () => {
            late += 100;
            return now() + late;
          };
          try {
            const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
            const type = (/** @type {string} */ value) => {
              set.call(box, value);
              box.dispatchEvent(new Event('input', { bubbles: true }));
            };
            type(text);
            const rows = document.querySelectorAll('button[data-room-id]').length;
            pressed.forEach((key) =>
              box.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
            );
            if (next) type(next);
            return rows;
          } finally {
            delete performance.now;
          }
        },
        [typed, keys, typedOn]
      );
    const before = page.url();
    const stays = async (what) => {
      await page.waitForTimeout(300);
      assert.equal(page.url(), before, what);
      assert.equal(await find.box.count(), 1, what);
    };
    await find.open();
    assert.equal(await typeAndPress('nowhere', ['Enter']), 0, 'the search still runs');
    await find.offers([]);
    await stays('nothing found opens nothing');
    // Typed on, the Return before is not for the new words.
    await typeAndPress('ad', ['Enter'], 'trail');
    await find.offers(['Trail Notes']);
    await stays('typed on');
    await typeAndPress('harbor', ['Enter', 'ArrowDown']);
    await find.offers(['Harbor Plans']);
    await stays('the selection was moved');
    // Closed, it opens nothing any more.
    await typeAndPress('ada', ['Enter', 'Escape']);
    await find.closed();
    await page.waitForTimeout(300);
    assert.equal(page.url(), before, 'closed');
    await find.open();
    assert.equal(await typeAndPress('ada', ['Enter']), 0, 'the search still runs');
    await find.closed();
    await eventually(() => page.url().endsWith('/home/!ada%3Aexample.org'), true, 'the chat');
  });

  check('Return that only confirms a composed word opens nothing', {}, async (find, view) => {
    const { page } = view;
    await find.open();
    const before = page.url();
    /** Types `text`, where it is given, and confirms it as an input method does. */
    const confirm = (text) =>
      find.box.evaluate((/** @type {HTMLInputElement} */ box, typed) => {
        const now = performance.now.bind(performance);
        let late = 0;
        // As above: the search of what is typed still runs at the Return.
        performance.now = () => {
          late += 100;
          return now() + late;
        };
        try {
          if (typed) {
            const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
            set.call(box, typed);
            box.dispatchEvent(new Event('input', { bubbles: true }));
          }
          const init = { key: 'Enter', bubbles: true, cancelable: true };
          box.dispatchEvent(new KeyboardEvent('keydown', { ...init, isComposing: true }));
          // Safari sends it with the key code of the composition that ended.
          const after = new KeyboardEvent('keydown', init);
          Object.defineProperty(after, 'keyCode', { value: 229 });
          box.dispatchEvent(after);
        } finally {
          delete performance.now;
        }
      }, text);
    await confirm('harbor');
    await find.offers(['Harbor Plans']);
    await confirm();
    await page.waitForTimeout(300);
    assert.equal(page.url(), before);
    assert.equal(await find.box.count(), 1);
    // The next one is the user's.
    await page.keyboard.press('Enter');
    await find.closed();
    await eventually(() => view.title.innerText(), 'Harbor Plans');
  });

  check(
    'a pick opens the room within its space, and a space on its lobby',
    {},
    async (find, view) => {
      const { page } = view;
      await find.open();
      await find.finds('looms', ['Looms Makers Guild']);
      await find.rows.first().click();
      await find.closed();
      await eventually(
        () => page.url().endsWith('#/!guild%3Aexample.org/!looms%3Aexample.org'),
        true,
        'the room in its space'
      );
      await find.open();
      await find.finds('*craft', ['Crafts Makers Guild']);
      await page.keyboard.press('Enter');
      await find.closed();
      await eventually(
        () => page.url().endsWith('#/!crafts%3Aexample.org/lobby'),
        true,
        'the lobby'
      );
    }
  );

  check(
    'a room in several spaces is listed under the one it shares its people with',
    {},
    async (find, view) => {
      await view.world('addRoom', { roomId: '!annex:example.org', name: 'Annex', isSpace: true });
      await view.world('setSpaces', [
        {
          roomId: '!annex:example.org',
          children: [{ roomId: '!attic:example.org', via: [], suggested: false, ts: 1 }],
        },
        {
          roomId: '!guild:example.org',
          children: [{ roomId: '!attic:example.org', via: [], suggested: false, ts: 1 }],
        },
      ]);
      // Until one of them shares someone who stands out, none is named.
      const power = { users: { '@dov:example.org': 100 }, users_default: 0 };
      await view.world(
        'change',
        '!attic:example.org',
        {},
        { creators: ['@dov:example.org'], powerLevels: power }
      );
      await find.open();
      await find.finds('attic', ['Attic']);
      await view.world('change', '!guild:example.org', {}, { powerLevels: power });
      await find.offers(['Attic Makers Guild']);
    }
  );

  check('it closes on its shortcut, on Escape and by a click beside it', {}, async (find, view) => {
    const { page } = view;
    const nothingFocused = () => page.evaluate(() => document.activeElement === document.body);
    await find.open();
    await find.finds('trail', ['Trail Notes']);
    await page.keyboard.press('ControlOrMeta+k');
    await find.closed();
    // It starts empty again.
    await find.open();
    assert.equal(await find.box.inputValue(), '');
    // Escape closes it also with something typed, and leaves no focus behind.
    await find.box.pressSequentially('trail');
    await page.keyboard.press('Escape');
    await find.closed();
    assert.equal(await nothingFocused(), true);
    await view.button('Find a room').click();
    await find.box.waitFor();
    assert.equal(await view.button('Find a room').getAttribute('aria-expanded'), 'true');
    await page.mouse.click(10, 790);
    await find.closed();
    assert.equal(await view.button('Find a room').getAttribute('aria-expanded'), 'false');
    await eventually(() => page.url().endsWith('#/home/'), true, 'nothing under the click');
  });

  check('the shortcut opens nothing over another dialog', {}, async (find, view) => {
    const { page, over } = view;
    await view.button('Add a room').click();
    await over.getByRole('button', { name: 'Join with an address' }).waitFor();
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(100);
    assert.equal(await find.box.count(), 0);
    await page.keyboard.press('Escape');
    await over.getByRole('button', { name: 'Join with an address' }).waitFor({ state: 'detached' });
    await find.open();
  });

  check('the shortcut works over the settings', {}, async (find, view) => {
    await view.button('Settings').first().click();
    const about = view.page.getByRole('button', { name: 'About', exact: true });
    await about.waitFor();
    await find.open();
    await view.page.keyboard.press('Escape');
    await find.closed();
    assert.equal(await about.count(), 1, 'the settings stay');
  });

  check(
    'the shortcut works while a message is written',
    { at: `/home/${encodeURIComponent(TRAIL)}` },
    async (find, view) => {
      await view.composer.click();
      await view.ready();
      await view.composer.pressSequentially('Wait');
      await find.open();
      await find.finds('ledger', ['Ledger 4']);
      assert.equal(await view.composer.innerText(), 'Wait');
    }
  );

  check(
    'it follows the rooms while it is open, and keeps what it found',
    {},
    async (find, view) => {
      await find.open();
      await find.finds('trail', ['Trail Notes']);
      await view.world('addRoom', { roomId: '!mule:example.org', name: 'Mule Trail' });
      await find.offers(['Mule Trail', 'Trail Notes']);
      await view.world('change', '!mule:example.org', { name: 'Mule Trail Rides' });
      await find.offers(['Trail Notes', 'Mule Trail Rides']);
      await view.world('unread', TRAIL, { messages: 3, mentions: 1 });
      await find.offers(['Trail Notes 3', 'Mule Trail Rides']);
      assert.equal(await find.box.inputValue(), 'trail');
      await view.world('forget', '!mule:example.org');
      await find.offers(['Trail Notes 3']);
      // A message brings its room to the top of the latest.
      await find.finds(
        '',
        LATEST.map((row) => (row === 'Trail Notes' ? 'Trail Notes 3' : row))
      );
      await view.world('push', '!attic:example.org', {
        id: '$dust',
        sender: '@dov:example.org',
        text: 'Dusty',
      });
      await eventually(async () => (await find.offered())[0], 'Attic');
    }
  );

  check('of thousands of rooms those near are drawn', {}, async (find, view) => {
    const { page } = view;
    await find.open();
    const shelves = Array.from({ length: 3000 }, (_, index) => {
      const number = String(index).padStart(4, '0');
      return { roomId: `!shelf${number}:example.org`, name: `Shelf ${number}` };
    });
    await view.world('addRooms', shelves);
    await find.box.fill('shelf');
    await eventually(async () => (await find.offered())[0], 'Shelf 0000');
    const drawn = () => find.rows.count();
    assert.ok((await drawn()) < 80, `${await drawn()} drawn at the top`);
    // The arrows lead to the last of them, the middle, and back to the first.
    await page.keyboard.press('ArrowUp');
    await find.rows.filter({ hasText: 'Shelf 2999' }).waitFor();
    const mark = () => page.locator('button[data-room-id][aria-pressed="true"]').innerText();
    assert.equal(await mark(), 'Shelf 2999');
    assert.ok((await drawn()) < 80, `${await drawn()} drawn at the end`);
    await page.keyboard.press('ArrowDown');
    await eventually(async () => (await find.offered())[0], 'Shelf 0000');
    // Another query starts at the top again.
    await page.keyboard.press('ArrowUp');
    await find.box.fill('shelf 12');
    await eventually(async () => (await find.offered())[0], 'Shelf 1200');
    await eventually(mark, 'Shelf 1200');
  });

  check('the mark stays in the list when its rooms go', {}, async (find, view) => {
    await find.open();
    await find.offers(LATEST);
    await view.page.keyboard.press('ArrowUp');
    await eventually(() => find.marked(), [LATEST.length - 1]);
    await view.world('forget', '!notices:example.org');
    await view.world('forget', '!attic:example.org');
    await find.offers(LATEST.slice(0, -2));
    await eventually(() => find.marked(), [LATEST.length - 3], 'the last one that is left');
    await view.page.keyboard.press('ArrowUp');
    await eventually(() => find.marked(), [LATEST.length - 4]);
    await view.page.keyboard.press('ArrowDown');
    await view.page.keyboard.press('Enter');
    await find.closed();
    await eventually(() => view.page.url().endsWith('/home/!dov%3Aexample.org'), true, 'Dov');
  });

  check('an account without rooms is told so', {}, async (find, view) => {
    const ids = await view.page.evaluate(() => [
      'ada',
      'attic',
      'crafts',
      'dov',
      'garden',
      'guild',
      'harbor',
      'kilns',
      'ledger',
      'looms',
      'notices',
      'trail',
    ]);
    await Promise.all(ids.map((id) => view.world('forget', `!${id}:example.org`)));
    await find.open();
    await view.over.getByText('No rooms or direct chats yet', { exact: true }).waitFor();
    await find.finds('#', []);
    await view.over.getByText('No rooms yet', { exact: true }).waitFor();
    await find.finds('@', []);
    await view.over.getByText('No direct chats yet', { exact: true }).waitFor();
    await find.finds('*', []);
    await view.over.getByText('No spaces yet', { exact: true }).waitFor();
  });

  check('its foot names the prefixes and the shortcut', {}, async (find, view) => {
    await find.open();
    await view.over
      .getByText(
        'Start with # for rooms, @ for direct chats or * for spaces. Ctrl+K opens Find Rooms.'
      )
      .waitFor();
  });

  check(
    'on a phone it is a page of its own, which Back closes',
    { phone: true },
    async (find, view) => {
      const { page } = view;
      await view.button('Find a room').tap();
      await find.box.waitFor();
      await page.getByText('Find Rooms', { exact: true }).last().waitFor();
      await find.offers(LATEST);
      // No keyboard comes up before the box is tapped.
      assert.equal(await find.focused(), false);
      assert.equal(await page.getByText('opens Find Rooms').count(), 0);
      const covers = () =>
        page.locator('[data-mobile-fullscreen]').evaluate((one) => {
          const { left, top, width, height } = one.getBoundingClientRect();
          return [left, top, width, height];
        });
      await eventually(covers, [0, 0, 390, 780], 'it covers the window');
      await page.evaluate(() => window.history.back());
      await find.closed();
      await eventually(() => page.url().endsWith('#/home/'), true, 'still at home');

      await view.button('Find a room').tap();
      await view.button('Close').tap();
      await find.closed();

      // A pick leaves no step of its own behind.
      await view.button('Find a room').tap();
      await find.box.fill('trail');
      await find.offers(['Trail Notes']);
      await find.rows.first().tap();
      await find.closed();
      await eventually(() => view.title.innerText(), 'Trail Notes');
      await page.evaluate(() => window.history.back());
      await eventually(() => page.url().endsWith('#/home/'), true, 'one step back is home');
      await eventually(() => find.box.count(), 0);
    }
  );
});
