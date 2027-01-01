import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunCommand } from '../../../backend/hooks';
import type { EventItem } from '../../../backend/protocol.gen';
import { BackendError } from '../../../backend/client';
import {
  FILTERED_PAGES_MAX,
  currentTextMatches,
  readPublicSearchPage,
  recheckPublicHits,
} from './publicSearch';
import type { ChangeWatch, ServerSearchPage } from './publicSearch';
import type { RoomFindings } from './searchResults';
import { changesSince, resultChanged } from './usePublicSearchChanges';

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

test('keeps only unique visible hits when the homeserver includes ignored hits', async () => {
  const { command } = backend({
    '': { count: 99, next_batch: 'last', results: [hidden, kept('first')] },
    last: { results: [kept('first'), kept('second'), hidden] },
  });
  const page = await readPublicSearchPage(command, params);
  assert.deepEqual(
    page.results?.map(({ result }) => result.event_id),
    ['$first', '$second']
  );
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

const instantTimers = (t: test.TestContext) => {
  const orig = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => {
    queueMicrotask(() => fn(...args));
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  t.after(() => {
    globalThis.setTimeout = orig;
  });
};

test('a look-up that keeps failing leaves the hit as the homeserver gave it, not the page failed', async (t) => {
  instantTimers(t);
  const failing = kept('failing');
  const tries: Record<string, number> = {};
  const { command: base } = backend({
    '': { results: [kept('first'), failing, kept('last')] },
  });
  const command = (async (method: string, args: { eventId?: string }) => {
    if (method === 'event.item' && args.eventId) {
      tries[args.eventId] = (tries[args.eventId] ?? 0) + 1;
      if (args.eventId === '$failing') {
        throw new BackendError({
          code: 'matrix',
          message: 'slow down',
          matrix: { errcode: 'M_LIMIT_EXCEEDED', status: 429, retryAfterMs: 10 },
        });
      }
    }
    return base(method as never, args as never);
  }) as unknown as RunCommand;
  const page = await readPublicSearchPage(command, { ...params, ignoredSenders: [] });
  assert.deepEqual(
    page.results?.map(({ result }) => result.event_id),
    ['$first', '$failing', '$last']
  );
  assert.deepEqual(page.results?.[1], failing);
  // Tried again before giving up.
  assert.equal(tries.$failing, 3);
});

test('a look-up that fails once is tried again and checked', async (t) => {
  instantTimers(t);
  const stale = kept('stale');
  let failed = false;
  const { command: base } = backend(
    { '': { results: [stale, kept('kept')] } },
    { $stale: current(stale, 'a sailboat', true) }
  );
  const command = (async (method: string, args: { eventId?: string }) => {
    if (method === 'event.item' && args.eventId === '$stale' && !failed) {
      failed = true;
      throw new BackendError({ code: 'network', message: 'the connection dropped' });
    }
    return base(method as never, args as never);
  }) as unknown as RunCommand;
  const page = await readPublicSearchPage(command, { ...params, ignoredSenders: [] });
  assert.deepEqual(
    page.results?.map(({ result }) => result.event_id),
    ['$kept']
  );
});

test('a hit that shows an edit names the edit, so that its deletion is noticed', async () => {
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
    { '': { results: [replacement] } },
    { $original: current(original, 'a lighthouse', true) }
  );
  const page = await readPublicSearchPage(command, { ...params, ignoredSenders: [] });
  const [hit] = page.results ?? [];
  assert.equal(hit.result.event_id, '$original');
  assert.equal(hit.editId, '$replacement');
  const item = { rank: 1, event: hit.result, context: hit.context ?? {}, editId: hit.editId };
  const groups = [{ roomId: hit.result.room_id, messages: [item] }] as unknown as RoomFindings[];
  // The deletion names the edit, not the message shown.
  const room = item.event.room_id;
  assert.equal(resultChanged(groups[0].messages[0], new Set(['$replacement'])), true);
  assert.equal(resultChanged(groups[0].messages[0], new Set(['$other'])), false);
  assert.equal(groups[0].roomId, room);
});

test('a change the search saw while it checked a page is checked again before it shows', async () => {
  const { command: base } = backend({ '': { results: [kept('doomed'), kept('kept')] } });
  let deleted = false;
  const command = (async (method: string, args: { eventId?: string }) => {
    if (method === 'event.item' && args.eventId === '$doomed' && deleted) {
      return { ...current(kept('doomed'), ''), body: { t: 'redacted' } };
    }
    return base(method as never, args as never);
  }) as unknown as RunCommand;
  let seq = 4;
  const changed: string[] = [];
  const watch: ChangeWatch = {
    open: async () => {},
    seq: () => seq,
    since: (_roomId, from) => (seq > from ? new Set(changed) : new Set()),
    release: () => {},
  };
  const searched = { ...params, ignoredSenders: [] };
  const page = await readPublicSearchPage(command, searched, undefined, undefined, watch);
  assert.deepEqual(page.since, { '!room:example.org': 4 });
  // Deleted after its look-up, while the page was named.
  deleted = true;
  seq = 5;
  changed.push('$doomed');
  const groups: RoomFindings[] = [
    {
      roomId: '!room:example.org',
      messages: (page.results ?? []).map((hit) => ({
        rank: hit.rank,
        event: hit.result,
        context: { events_before: [], events_after: [], profile_info: {} },
      })),
    },
  ];
  const checked = await recheckPublicHits(
    command,
    groups,
    (item, roomId) => resultChanged(item, watch.since(roomId, page.since?.[roomId] ?? 0), true),
    'lighthouse'
  );
  assert.deepEqual(
    checked.flatMap(({ messages: items }) => items.map(({ event }) => event.event_id)),
    ['$kept']
  );
});

test('changes after a position are named, or all when some were missed', () => {
  const snapshot = {
    seq: 7,
    missed: 2,
    recent: [5, 6, 7].map((seq) => ({ seq, eventId: `$${seq}` })),
  };
  assert.deepEqual(changesSince(snapshot, 7), new Set());
  assert.deepEqual(changesSince(snapshot, 5), new Set(['$6', '$7']));
  // Changes before the window, or missed after the position.
  assert.equal(changesSince(snapshot, 1), 'all');
  assert.equal(changesSince({ ...snapshot, missed: 6 }, 5), 'all');
  assert.deepEqual(changesSince(undefined, 3), new Set());
  // Another backend counts from a number of its own, above or below.
  [900, 1].forEach((first) => {
    const anew = { seq: first, missed: first, recent: [] };
    assert.equal(changesSince(anew, 5), 'all');
    assert.deepEqual(changesSince(anew, first), new Set());
  });
});

test('an edited text matches as near as the homeserver search would', () => {
  // Another form of a word, and a word the search takes as a prefix.
  assert.equal(currentTextMatches('Two lanterns on the pier', 'lantern'), true);
  assert.equal(currentTextMatches('The lantern was lit', 'lanterns'), true);
  assert.equal(currentTextMatches('Lighting the lantern', 'lit'), false);
  assert.equal(currentTextMatches('Lanterns everywhere', 'lant'), true);
  assert.equal(currentTextMatches('A sailboat', 'lantern'), false);
  // A quoted phrase: its words in that order, not only somewhere.
  assert.equal(currentTextMatches('the red lantern is lit', '"red lantern"'), true);
  assert.equal(currentTextMatches('a lantern, red and old', '"red lantern"'), false);
  assert.equal(currentTextMatches('a lantern, red and old', 'red lantern'), true);
  // Unspaced scripts match anywhere.
  assert.equal(currentTextMatches('灯台の明かり', '明かり'), true);
});

test('a hit known to have changed stays hidden while it cannot be checked again', async (t) => {
  instantTimers(t);
  const { command: base } = backend({ '': { results: [kept('doomed'), kept('kept')] } });
  let offline = false;
  const command = (async (method: string, args: { eventId?: string }) => {
    if (method === 'event.item' && offline && args.eventId === '$doomed') {
      throw new BackendError({ code: 'network', message: 'the connection dropped' });
    }
    return base(method as never, args as never);
  }) as unknown as RunCommand;
  const page = await readPublicSearchPage(command, { ...params, ignoredSenders: [] });
  // Deleted elsewhere while the page was named, and the connection drops.
  offline = true;
  const groups: RoomFindings[] = [
    {
      roomId: '!room:example.org',
      messages: (page.results ?? []).map((hit) => ({
        rank: hit.rank,
        event: hit.result,
        context: { events_before: [], events_after: [], profile_info: {} },
      })),
    },
  ];
  const checked = await recheckPublicHits(
    command,
    groups,
    (item) => item.event.event_id === '$doomed',
    'lighthouse'
  );
  assert.deepEqual(
    checked.flatMap(({ messages: items }) => items.map(({ event }) => event.event_id)),
    ['$kept']
  );
});

test('filters the homeserver cannot apply are applied here, from the message as it reads now', async () => {
  const picture = {
    ...kept('picture'),
    result: {
      ...kept('picture').result,
      origin_server_ts: 5,
      content: { msgtype: 'm.image', body: 'a lighthouse', url: 'mxc://example.org/x' },
    },
  };
  const reacted = kept('reacted');
  const { command: searching } = backend(
    { '': { results: [kept('plain'), picture, reacted] } },
    {
      $picture: {
        ...current(picture, 'a lighthouse'),
        body: { t: 'message', eventType: 'm.room.message', content: picture.result.content },
      },
    }
  );
  // The reactions come from the homeserver's relations of each message.
  const command = (async (method: string, args: { path?: string }) => {
    if (method === 'raw.request' && args.path?.includes('/relations/')) {
      const chunk = args.path.includes(encodeURIComponent('$reacted'))
        ? [
            {
              sender: '@ola:example.org',
              origin_server_ts: 2,
              content: { 'm.relates_to': { rel_type: 'm.annotation', key: '👍' } },
            },
          ]
        : [];
      return { chunk };
    }
    return searching(method as never, args as never);
  }) as unknown as RunCommand;
  const pictures = await readPublicSearchPage(command, {
    ...params,
    filters: { hasTypes: ['image'] },
  });
  assert.deepEqual(
    pictures.results?.map(({ result }) => result.event_id),
    ['$picture']
  );
  const thumbs = await readPublicSearchPage(command, {
    ...params,
    filters: { reactions: { predicates: [{ reactions: [{ canonicalKey: 'u:👍' }] }] } },
  });
  assert.deepEqual(
    thumbs.results?.map(({ result }) => result.event_id),
    ['$reacted']
  );
});

test('a filter that leaves out page after page stops after a bounded number, and says so', async () => {
  const pages: Record<string, ServerSearchPage> = {};
  for (let i = 0; i < 30; i += 1) {
    pages[i === 0 ? '' : `p${i}`] = {
      next_batch: `p${i + 1}`,
      results: [
        { ...kept(`m${i}`), result: { ...kept(`m${i}`).result, origin_server_ts: 100 - i } },
      ],
    };
  }
  const { command, read } = backend(pages);
  const page = await readPublicSearchPage(command, {
    ...params,
    filters: { mentionedRoom: true },
  });
  assert.deepEqual(page.results, []);
  assert.equal(page.bounded, true);
  assert.equal(read.length, FILTERED_PAGES_MAX);
  assert.equal(page.next_batch, `p${FILTERED_PAGES_MAX}`);
  // How far it read, for the merged list to show what is newer.
  assert.equal(page.reached, 100 - (FILTERED_PAGES_MAX - 1));
});

test('newest first, a page older than the earliest date asked for is the last', async () => {
  const { command, read } = backend({
    '': {
      next_batch: 'more',
      results: [
        { ...kept('new'), result: { ...kept('new').result, origin_server_ts: 50 } },
        { ...kept('old'), result: { ...kept('old').result, origin_server_ts: 5 } },
      ],
    },
    more: { results: [kept('older')] },
  });
  const page = await readPublicSearchPage(command, { ...params, filters: { afterTs: 10 } });
  assert.deepEqual(
    page.results?.map(({ result }) => result.event_id),
    ['$new']
  );
  assert.equal(page.next_batch, undefined);
  assert.deepEqual(read, ['']);
});
