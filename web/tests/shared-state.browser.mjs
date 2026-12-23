// Run with a local Vite server: SHARED_STATE_TEST_URL=http://127.0.0.1:8082 node tests/shared-state.browser.mjs
import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.SHARED_STATE_TEST_BROWSER ?? 'msedge');
const base = process.env.SHARED_STATE_TEST_URL ?? 'http://127.0.0.1:8082';
const context = await browser.newContext();
const errors = [];

/** A tab with the harness page, and its functions as functions here. */
const openTab = async () => {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    // The page has no icon, which the browser asks for all the same.
    if (message.type() !== 'error' || message.text().startsWith('Failed to load resource')) return;
    errors.push(message.text());
  });
  await page.goto(`${base}/tests/shared-state.html`);
  await page.waitForFunction(() => window.sharedStateTests);
  const run =
    (name) =>
    (...args) =>
      page.evaluate(({ method, given }) => window.sharedStateTests[method](...given), {
        method: name,
        given: args,
      });
  return {
    page,
    show: run('show'),
    again: run('again'),
    joined: run('joined'),
    directs: run('directs'),
    parents: run('parents'),
    unread: run('unread'),
    drawn: run('drawn'),
    listening: run('listening'),
    stored: run('stored'),
    writes: run('writes'),
    beside: run('beside'),
    add: run('add'),
    keep: run('keep'),
    fill: run('fill'),
    forget: run('forget'),
  };
};

const values = (drawn) => drawn.map(({ value }) => value);
/** The change drew the component, and never with anything but `value`. */
const drewOnly = (drawn, value, what) => {
  assert.ok(drawn.length > 0, `${what}: not drawn again`);
  drawn.forEach((one) => assert.deepEqual(one.value, value, what));
  return drawn.at(-1);
};
const drewNothing = (drawn, what) => assert.deepEqual(values(drawn), [], what);

const lists = async (tab) => {
  await tab.parents({
    '!in-a': ['!space-a'],
    '!space-sub': ['!space-a'],
    '!in-sub': ['!space-sub'],
  });
  await tab.directs(['!dm']);
  await tab.joined(['!home', '!space-a', '!dm', '!in-a', '!in-sub', '!space-sub']);

  // Each list is there the first time it is drawn, and drawn again only by a
  // change of its own rooms: not by a room, a chat or a space of another list.
  const joined = ['!home', '!space-a', '!dm', '!in-a', '!in-sub', '!space-sub'];
  const cases = [
    { list: 'home', has: ['!home'], other: '!space-new', own: '!new' },
    { list: 'people', has: ['!dm'], other: '!new', own: undefined },
    { list: 'rail', has: ['!space-a'], other: '!new', own: '!space-new' },
    { list: 'spaces', has: ['!space-a', '!space-sub'], other: '!new', own: '!space-new' },
    { list: 'below', spaceId: '!space-a', has: ['!in-a', '!in-sub'], other: '!new' },
    { list: 'searched', spaceId: '!space-a', has: ['!in-a', '!in-sub'], other: '!new' },
    { list: 'spacesBelow', spaceId: '!space-a', has: ['!space-sub'], other: '!new' },
  ];
  for (const { list, spaceId, has, other, own } of cases) {
    await tab.joined(joined);
    const first = drewOnly(await tab.show({ list, spaceId }), has, `${list}, first drawn`);
    drewNothing(await tab.joined([other, ...joined]), `${list}, a room of another list`);
    const again = drewOnly(await tab.again(), has, `${list}, drawn again`);
    assert.equal(again.object, first.object, `${list} is the same array while it does not change`);
    assert.equal(again.scope, first.scope, `${list} keeps its selector`);
    if (own) {
      const more = drewOnly(await tab.joined([...joined, own]), [...has, own], `${list}, one more`);
      assert.notEqual(more.object, first.object);
    }
    drewOnly(
      await tab.joined(joined.filter((roomId) => roomId !== has[0])),
      has.slice(1),
      `${list}, one less`
    );
  }

  // The same rooms in another order are another list.
  await tab.joined(joined);
  await tab.show({ list: 'below', spaceId: '!space-a' });
  drewOnly(await tab.joined([...joined].reverse()), ['!in-sub', '!in-a'], 'another order');
  await tab.joined(joined);

  // Another space is another list from the first time it is drawn: never the
  // last space's rooms under it.
  drewOnly(await tab.show({ list: 'below', spaceId: '!space-sub' }), ['!in-sub'], 'another space');
  drewOnly(
    await tab.show({ list: 'below', spaceId: '!space-a' }),
    ['!in-a', '!in-sub'],
    'and back'
  );

  // So is one whose rooms were arranged anew, or one with another chat.
  const arranged = drewOnly(
    await tab.parents({ '!in-a': ['!space-a'], '!home': ['!space-a'] }),
    ['!home', '!in-a'],
    'spaces arranged anew'
  );
  await tab.show({ list: 'home' });
  drewOnly(await tab.parents({}), ['!home', '!in-a', '!in-sub'], 'rooms in no space are in Home');
  drewOnly(await tab.directs(['!dm', '!home']), ['!in-a', '!in-sub'], 'a room made a direct chat');
  await tab.show({ list: 'people' });
  drewOnly(await tab.directs(['!home']), ['!home'], 'a chat made a room');
  assert.ok(arranged.scope !== undefined);

  // Nothing listens to the rooms once the list is gone.
  assert.equal(await tab.listening(), 1);
  drewNothing(await tab.show(undefined), 'nothing shown');
  assert.equal(await tab.listening(), 0);
  drewNothing(await tab.joined(['!new']), 'a list no longer shown');
};

const unread = async (tab) => {
  await tab.unread({ '!a': [3, 1], '!b': [2, 0] });

  // A room's row: drawn again by its own counts alone.
  const first = drewOnly(
    await tab.show({ room: '!a' }),
    { total: 3, highlight: 1, from: null },
    'a room, first drawn'
  );
  drewNothing(await tab.unread({ '!a': [3, 1], '!b': [7, 2] }), "another room's counts");
  drewNothing(await tab.unread({ '!a': [3, 1] }), 'another room read');
  const kept = drewOnly(await tab.again(), first.value, 'a room, drawn again');
  assert.equal(kept.object, first.object, 'an equal state is the same object');
  drewOnly(await tab.unread({ '!a': [4, 1] }), { total: 4, highlight: 1, from: null }, 'a message');
  drewOnly(await tab.unread({ '!a': [4, 2] }), { total: 4, highlight: 2, from: null }, 'a mention');
  drewOnly(
    await tab.unread({ '!a': [4, 2, true] }),
    { total: 4, highlight: 2, from: null, local: true },
    'shown in its own row only'
  );
  drewOnly(await tab.unread({}), undefined, 'the room read');
  drewNothing(await tab.unread({ '!b': [1, 0] }), 'another room while this one is read');
  drewOnly(await tab.unread({ '!a': [0, 0] }), { total: 0, highlight: 0, from: null }, 'a dot');
  drewOnly(await tab.show({ room: '!b' }), undefined, 'another room in its place');

  // Several rooms: drawn again by their sum, or by which of them are unread.
  await tab.unread({ '!a': [3, 1], '!b': [2, 0], '!c': [9, 9] });
  const both = ['!a', '!b'];
  const sum = drewOnly(
    await tab.show({ rooms: both }),
    { total: 5, highlight: 1, from: both },
    'several rooms, first drawn'
  );
  drewNothing(await tab.unread({ '!a': [3, 1], '!b': [2, 0] }), 'a room that is not among them');
  drewNothing(await tab.unread({ '!a': [1, 1], '!b': [4, 0] }), 'the same sum of the same rooms');
  assert.equal((await tab.again()).at(-1).object, sum.object);
  drewOnly(
    await tab.unread({ '!a': [5, 1] }),
    { total: 5, highlight: 1, from: ['!a'] },
    'one read'
  );
  drewOnly(
    await tab.unread({ '!b': [5, 1] }),
    { total: 5, highlight: 1, from: ['!b'] },
    'the other'
  );
  drewOnly(
    await tab.show({ rooms: ['!a', '!c'] }),
    undefined,
    'other rooms, from the first time they are drawn'
  );

  // Rooms named anew at every draw are drawn once for each change.
  const anew = { rooms: both, namedAnew: true };
  const value = { total: 5, highlight: 1, from: ['!b'] };
  assert.deepEqual(values(await tab.show(anew)), [value]);
  assert.deepEqual(values(await tab.unread({ '!b': [6, 1] })), [{ ...value, total: 6 }]);

  assert.equal(await tab.listening(), 1);
  await tab.show(undefined);
  assert.equal(await tab.listening(), 0);
  drewNothing(await tab.unread({ '!a': [8, 8] }), 'an unread state no longer shown');
};

const keptUnseen = async () => {
  const [one, other] = [await openTab(), await openTab()];
  await one.beside();
  await other.beside();
  /** Waits until `where` has heard of everything stored so far. */
  const heard = async (where, from) => {
    const mark = where.page.evaluate(
      () =>
        new Promise((resolve) => {
          window.addEventListener('storage', function listen({ key }) {
            if (key !== 'mark') return;
            window.removeEventListener('storage', listen);
            resolve(undefined);
          });
          window.name = 'listening';
        })
    );
    await where.page.waitForFunction(() => window.name === 'listening');
    await from.page.evaluate(() => window.localStorage.setItem('mark', `${Math.random()}`));
    await mark;
    await where.page.evaluate(() => {
      window.name = '';
    });
  };

  // Neither tab shows the value: each goes on from what the other stored.
  await one.add('one');
  await heard(other, one);
  await other.add('two');
  assert.equal(await one.stored(), '["one","two"]');
  await heard(one, other);
  await one.add('three');
  assert.equal(await one.stored(), '["one","two","three"]');
  await heard(other, one);
  // Shown at last, it is the stored one from the first time it is drawn.
  drewOnly(await other.show({ kept: true }), ['one', 'three', 'two'], 'stored by the other tab');

  // The storage cleared as a whole: the other tab goes on with what it shows,
  // and writes nothing back by itself.
  const writes = await other.writes();
  await other.again();
  await one.page.evaluate(() => window.localStorage.clear());
  await heard(other, one);
  assert.deepEqual(values(await other.drawn()), [['one', 'three', 'two']]);
  assert.equal(await other.stored(), null);
  assert.equal(await other.writes(), writes);
  await other.add('four');
  assert.equal(await one.stored(), '["one","two","three","four"]');

  // What cannot be read leaves the last value on the screen.
  await one.page.evaluate((key) => window.localStorage.setItem(key, '5'), 'kept@riley:example.org');
  await heard(other, one);
  drewOnly(await other.again(), ['four', 'one', 'three', 'two'], 'another shape');

  await one.forget();
  await one.page.close();
  await other.page.close();
};

const kept = async (tab) => {
  const other = await openTab();
  const shows = (where, value) =>
    where.page.waitForFunction(
      (wanted) => JSON.stringify(window.sharedStateTests.drawn().at(-1)?.value) === wanted,
      JSON.stringify(value)
    );

  drewOnly(await tab.show({ kept: true }), [], 'nothing kept');
  drewOnly(await other.show({ kept: true }), [], 'nothing kept');

  // What one tab keeps is stored at once and shows in the other, which draws
  // it once and stores nothing itself.
  assert.equal(await tab.keep(['one']), undefined);
  drewOnly(await tab.drawn(), ['one'], 'the tab it was kept in');
  assert.equal(await tab.stored(), '["one"]');
  await shows(other, ['one']);
  assert.deepEqual(values(await other.drawn()), [[], ['one']]);
  assert.equal(await other.writes(), 0);

  // And back: the other tab goes on from there, and loses nothing.
  await other.keep(['one', 'two']);
  await shows(tab, ['one', 'two']);
  assert.equal(await tab.stored(), '["one","two"]');
  assert.equal(await tab.writes(), 1);

  // Another value stored or removed there draws nothing; its own removal does.
  await tab.again();
  await other.page.evaluate(() => {
    window.localStorage.setItem('kept', '["other"]');
    window.localStorage.setItem('kept@riley:example.org.net', '["other"]');
  });
  await other.forget();
  await shows(tab, []);
  assert.deepEqual(values(await tab.drawn()), [['one', 'two'], []]);

  // A tab that no longer shows it, or starts later, is not in the way.
  await other.show(undefined);
  await tab.keep(['three']);
  await other.page.reload();
  await other.page.waitForFunction(() => window.sharedStateTests);
  drewOnly(await other.show({ kept: true }), ['three'], 'a tab started later');

  // A storage that is full keeps the last value; the tab shows the new one,
  // and who set it hears of it.
  await tab.fill();
  const long = 'x'.repeat(100);
  assert.equal(await tab.keep(['three', long]), 'QuotaExceededError');
  drewOnly(await tab.drawn(), ['three', long], 'kept in this tab alone');
  assert.equal(await tab.stored(), '["three"]');
  assert.deepEqual(values(await other.drawn()), [['three']]);
};

try {
  const tab = await openTab();
  await lists(tab);
  await unread(tab);
  await keptUnseen();
  await kept(tab);
  assert.deepEqual(errors, []);
  console.log('shared-state: all passed');
} finally {
  await context.close();
  await browser.close();
}
