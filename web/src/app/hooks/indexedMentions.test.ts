import test from 'node:test';
import assert from 'node:assert/strict';
import type { SearchPage, SearchParams } from '../../backend/protocol.gen';
import {
  emptyIndexedMentions,
  mentionSearches,
  nextIndexedMentions,
  nextIndexedMentionsInOrder,
  searchableName,
} from './indexedMentions';

// A page as the index answers it; the stamp is the page's caller's to check.
type Page = Omit<SearchPage, 'stamp'>;
const stamped = (page: Page): SearchPage => ({ ...page, stamp: { revision: 1, session: 's' } });

const hit = (id: string, ts: number, sender: string, body: string) => ({
  event: { event_id: id, origin_server_ts: ts, sender, content: { msgtype: 'm.text', body } },
  reactions: [],
});

test("a room's mentions come from the index, a page of each search at a time", async () => {
  const asked: SearchParams[] = [];
  const pages: Record<string, Page[]> = {
    me: [
      {
        results: [hit('$2', 2, '@other:x', 'hi @me:x'), hit('$own', 3, '@me:x', '@me:x')],
        next: 'c1',
      },
      { results: [hit('$1', 1, '@other:x', 'old @me:x')] },
    ],
    Fox: [{ results: [hit('$3', 3, '@other:x', 'Fox, look'), hit('$4', 4, '@other:x', 'Foxes')] }],
  };
  const run = async (params: SearchParams) => {
    asked.push(params);
    return stamped(pages[params.terms ? params.terms : 'me'].shift()!);
  };
  const searches = mentionSearches('!r:x', ['Fox', ' ']);
  assert.equal(searches.length, 2);
  const cursors: Array<string | null | undefined> = [];
  // Checked again as the live scan checks: "Foxes" is not the name.
  const matches = (content: Record<string, unknown>) => /@me:x|\bFox\b/.test(String(content.body));
  const first = await nextIndexedMentions(searches, cursors, run, '@me:x', matches, 50);
  assert.deepEqual(
    first.found.map((m) => m.eventId),
    ['$2', '$3']
  );
  assert.equal(first.hasMore, true);
  const second = await nextIndexedMentions(searches, cursors, run, '@me:x', matches, 50);
  assert.deepEqual(
    second.found.map((m) => m.eventId),
    ['$1']
  );
  assert.equal(second.hasMore, false);
  // The name's search was at its end: it was not asked again.
  assert.equal(asked.length, 3);
  assert.equal(asked[2].cursor, 'c1');
  assert.ok(asked.every((params) => params.rooms[0] === '!r:x' && params.order === 'newest'));
});

test('the mentions of several searches show newest first, none above what is shown', async () => {
  // The user ID's search reaches only down to 9 with its first page, while
  // the name's search already found 7 and 1: 1 waits until no search can
  // still find anything newer.
  const pages: Record<string, Page[]> = {
    me: [
      {
        results: [hit('$10', 10, '@other:x', '@me:x'), hit('$9', 9, '@other:x', '@me:x')],
        next: 'm1',
      },
      { results: [hit('$8', 8, '@other:x', '@me:x')] },
    ],
    Fox: [{ results: [hit('$7', 7, '@other:x', 'Fox'), hit('$1', 1, '@other:x', 'Fox')] }],
  };
  const run = async (params: SearchParams) =>
    stamped(pages[params.terms ? params.terms : 'me'].shift()!);
  const searches = mentionSearches('!r:x', ['Fox']);
  const state = emptyIndexedMentions();
  const matches = () => true;
  const first = await nextIndexedMentionsInOrder(searches, state, run, '@me:x', matches, 2);
  assert.deepEqual(
    first.found.map((m) => m.eventId),
    ['$10', '$9']
  );
  assert.equal(first.hasMore, true);
  const second = await nextIndexedMentionsInOrder(searches, state, run, '@me:x', matches, 2);
  assert.deepEqual(
    second.found.map((m) => m.eventId),
    ['$8', '$7', '$1'],
    'nothing newer than $9 comes after it'
  );
  assert.equal(second.hasMore, false);
});

test('a search that goes on past an empty page holds what is older than where it was', async () => {
  const pages: Record<string, Page[]> = {
    me: [
      { results: [hit('$9', 9, '@other:x', '@me:x')], next: 'm1' },
      { results: [], next: 'm2' },
      { results: [hit('$5', 5, '@other:x', '@me:x')] },
    ],
    Fox: [{ results: [hit('$8', 8, '@other:x', 'Fox'), hit('$2', 2, '@other:x', 'Fox')] }],
  };
  const run = async (params: SearchParams) =>
    stamped(pages[params.terms ? params.terms : 'me'].shift()!);
  const state = emptyIndexedMentions();
  const next = () =>
    nextIndexedMentionsInOrder(
      mentionSearches('!r:x', ['Fox']),
      state,
      run,
      '@me:x',
      () => true,
      2
    );
  assert.deepEqual(
    (await next()).found.map((m) => m.eventId),
    ['$9']
  );
  assert.deepEqual(
    (await next()).found.map((m) => m.eventId),
    [],
    '$8 waits: $9 was as far as it got'
  );
  assert.deepEqual(
    (await next()).found.map((m) => m.eventId),
    ['$8', '$5', '$2']
  );
});

test('a name without a letter or digit cannot be looked up in the index', () => {
  assert.equal(searchableName('Fox'), true);
  assert.equal(searchableName('Zoë'), true);
  assert.equal(searchableName('瑞'), true);
  assert.equal(searchableName('٣'), true);
  assert.equal(searchableName('...'), false);
  assert.equal(searchableName('¯\\_(ツ)_/¯'), true);
  assert.equal(searchableName('★彡'), true);
  assert.equal(searchableName('★ ☆ -_-'), false);
});

test('blocked senders are excluded from indexed mentions while allowed senders stay', async () => {
  const pages: Record<string, Page[]> = {
    me: [
      {
        results: [
          hit('$blocked', 20, '@noisy:x', 'hi @me:x'),
          hit('$allowed', 10, '@friend:x', 'hey @me:x'),
        ],
      },
    ],
  };
  const run = async (params: SearchParams) =>
    stamped(pages[params.terms ? params.terms : 'me'].shift()!);
  const state = emptyIndexedMentions();
  const blocked = new Set(['@noisy:x']);
  const result = await nextIndexedMentionsInOrder(
    mentionSearches('!r:x', []),
    state,
    run,
    '@me:x',
    () => true,
    20,
    blocked
  );
  assert.deepEqual(
    result.found.map((m) => m.eventId),
    ['$allowed']
  );
});
