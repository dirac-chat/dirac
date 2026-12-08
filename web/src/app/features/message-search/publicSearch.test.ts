import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunCommand } from '../../../backend/hooks';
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
const backend = (pages: Record<string, ServerSearchPage>) => {
  const read: string[] = [];
  const command = (async (_method: string, { query }: { query?: string[][] }) => {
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
