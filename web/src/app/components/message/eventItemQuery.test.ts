import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient } from '@tanstack/react-query';
import { EventItem } from '../../../backend/protocol.gen';
import {
  FOUND_STALE_MS,
  MISS_STALE_MS,
  UNDECRYPTED_STALE_MS,
  eventItemQuery,
} from './eventItemQuery';

const item = (eventId: string, t = 'message') => ({ eventId, body: { t } } as unknown as EventItem);

const queryOf = (eventId: string, answer?: EventItem) => {
  const asked: string[] = [];
  const query = eventItemQuery('@me:example.org', '!room:example.org', eventId, async (...what) => {
    asked.push(JSON.stringify(what));
    if (!answer) throw new Error('not found');
    return answer;
  });
  return { asked, query };
};

test('previews of one event share one request for it as a timeline has it', async () => {
  const client = new QueryClient();
  const { asked, query } = queryOf('$pinned', item('$pinned'));
  const answers = await Promise.all([client.fetchQuery(query), client.fetchQuery(query)]);
  await client.fetchQuery(query);
  assert.deepEqual(asked, ['["event.item",{"roomId":"!room:example.org","eventId":"$pinned"}]']);
  assert.deepEqual(answers, [item('$pinned'), item('$pinned')]);
  client.clear();
});

test('an event that cannot be had is not asked for again at once', async () => {
  const client = new QueryClient();
  const { asked, query } = queryOf('$gone');
  assert.equal(await client.fetchQuery(query), null);
  assert.equal(await client.fetchQuery(query), null);
  assert.equal(asked.length, 1);
  client.clear();
});

test('a miss and an event still encrypted are asked for again while shown', () => {
  const { query } = queryOf('$e');
  const interval = (data: EventItem | null | undefined) =>
    query.refetchInterval({ state: { data } });
  assert.equal(interval(null), MISS_STALE_MS);
  assert.equal(interval(item('$e', 'utd')), UNDECRYPTED_STALE_MS);
  assert.equal(interval(item('$e')), false);
  assert.equal(interval(undefined), false);
});

test('an event that was read is asked for again after a while', () => {
  const stale = queryOf('$e').query.staleTime({ state: { data: item('$e') } });
  assert.equal(stale, FOUND_STALE_MS);
  assert.ok(Number.isFinite(stale));
});
