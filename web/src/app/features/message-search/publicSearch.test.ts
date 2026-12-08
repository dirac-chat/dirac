import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunCommand } from '../../../backend/hooks';
import type { EventItem } from '../../../backend/protocol.gen';
import { countPublicSearch, readPublicSearchPage } from './publicSearch';
import type { ServerSearchPage } from './publicSearch';

const kept = (id: string) => ({
  rank: 1,
  result: {
    event_id: `$${id}`,
    room_id: '!room:example.org',
    sender: '@marta:example.org',
    origin_server_ts: 1,
    type: 'm.room.message',
    content: { body: 'a lighthouse' },
  },
});
const hidden = {
  ...kept('hidden'),
  result: { ...kept('hidden').result, sender: '@ola:example.org' },
};
const params = {
  rooms: ['!room:example.org'],
  term: 'lighthouse',
  ignoredSenders: [hidden.result.sender],
};
const current = (hit: ReturnType<typeof kept>, body: string, edited = false): EventItem => ({
  id: hit.result.event_id,
  eventId: hit.result.event_id,
  sender: hit.result.sender,
  senderNameAmbiguous: false,
  ts: hit.result.origin_server_ts,
  isOwn: false,
  editable: false,
  edited,
  previousContents: [],
  canReply: false,
  highlighted: false,
  body: { t: 'message', eventType: 'm.room.message', content: { msgtype: 'm.text', body } },
  reactions: [],
  receipts: [],
});

const backend = (
  pages: Record<string, ServerSearchPage>,
  events: Record<string, EventItem> = {}
) => {
  const read: string[] = [];
  const command = (async (
    method: string,
    { query, eventId }: { query?: string[][]; eventId?: string }
  ) => {
    if (method === 'event.item' && eventId) {
      return events[eventId] ?? current(kept(eventId.slice(1)), 'a lighthouse');
    }
    const cursor = query?.[0][1] ?? '';
    read.push(cursor);
    assert.ok(pages[cursor], `unexpected cursor ${cursor}`);
    return { search_categories: { room_events: pages[cursor] } };
  }) as unknown as RunCommand;
  return { command, read };
};

test('fills past a homeserver page made entirely of ignored hits and keeps its continuation', async () => {
  const next = Array.from({ length: 20 }, (_, i) => kept(`visible-${i}`));
  const { command, read } = backend({
    '': { count: 25, next_batch: 'second', results: [hidden] },
    second: { next_batch: 'last', results: next },
    last: { results: [hidden, kept('tail')] },
  });
  const first = await readPublicSearchPage(command, params);
  assert.deepEqual(first.results, next);
  assert.equal(first.next_batch, 'last');
  assert.deepEqual(
    await readPublicSearchPage(command, params, first.next_batch).then((p) => p.results),
    [kept('tail')]
  );
  assert.deepEqual(read, ['', 'second', 'last']);
});

test('counts only unique visible hits even when the homeserver includes ignored hits in its estimate', async () => {
  const { command } = backend({
    '': { count: 99, next_batch: 'last', results: [hidden, kept('first')] },
    last: { results: [kept('first'), kept('second'), hidden] },
  });
  assert.equal(await countPublicSearch(command, params), 2);
});

test('drops a hit on replaced text and keeps looking past it', async () => {
  const stale = kept('stale');
  const { command } = backend(
    {
      '': { count: 8, next_batch: 'last', results: [stale] },
      last: { results: [kept('tail')] },
    },
    { $stale: current(stale, 'a sailboat', true) }
  );
  const page = await readPublicSearchPage(command, { ...params, ignoredSenders: [] });
  assert.deepEqual(
    page.results?.map(({ result }) => result.event_id),
    ['$tail']
  );
  assert.equal(page.count, 8);
  assert.equal(await countPublicSearch(command, params), 1);
});

test('shows only the current text and original identity for hits on both the original and an edit', async () => {
  const original = kept('original');
  const replacement = {
    ...kept('replacement'),
    result: {
      ...kept('replacement').result,
      content: {
        body: '* a lighthouse',
        'm.new_content': { body: 'a lighthouse' },
        'm.relates_to': { rel_type: 'm.replace', event_id: original.result.event_id },
      },
    },
  };
  const { command } = backend(
    { '': { count: 7, results: [replacement, original] } },
    { $original: { ...current(original, 'a lighthouse with a bell', true), threadRoot: '$root' } }
  );
  const page = await readPublicSearchPage(command, { ...params, ignoredSenders: [] });
  assert.equal(page.results?.length, 1);
  assert.equal(page.results?.[0].result.event_id, original.result.event_id);
  assert.equal(page.results?.[0].result.content.body, 'a lighthouse with a bell');
  assert.deepEqual(page.results?.[0].result.content['m.relates_to'], {
    rel_type: 'm.thread',
    event_id: '$root',
  });
  assert.deepEqual(page.highlights, ['lighthouse']);
  assert.equal(page.count, 7);
});

test('omits a deleted event even if the homeserver still returns it as a hit', async () => {
  const deleted = kept('deleted');
  const { command } = backend(
    { '': { count: 6, next_batch: 'last', results: [deleted] }, last: { results: [kept('tail')] } },
    { $deleted: { ...current(deleted, ''), body: { t: 'redacted' } } }
  );
  const page = await readPublicSearchPage(command, { ...params, ignoredSenders: [] });
  assert.deepEqual(
    page.results?.map(({ result }) => result.event_id),
    ['$tail']
  );
  assert.equal(page.count, 6);
});
