import test from 'node:test';
import assert from 'node:assert/strict';
import type { SearchPage, SearchParams } from '../../backend/protocol.gen';
import { mentionSearches, nextIndexedMentions } from './indexedMentions';

const hit = (id: string, ts: number, sender: string, body: string) => ({
  event: { event_id: id, origin_server_ts: ts, sender, content: { msgtype: 'm.text', body } },
  reactions: [],
});

test("a room's mentions come from the index, a page of each search at a time", async () => {
  const asked: SearchParams[] = [];
  const pages: Record<string, SearchPage[]> = {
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
    return pages[params.terms ? params.terms : 'me'].shift()!;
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
