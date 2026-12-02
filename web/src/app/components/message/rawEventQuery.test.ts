import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient } from '@tanstack/react-query';
import { rawEventQuery } from './rawEventQuery';

const counting = (answer: (eventId: string) => unknown) => {
  const asked: string[] = [];
  const load = async (_roomId: string, eventId: string) => {
    asked.push(eventId);
    const result = answer(eventId);
    if (result instanceof Error) throw result;
    return result;
  };
  return { asked, load };
};

test('previews of one event share one request and its answer', async () => {
  const client = new QueryClient();
  const { asked, load } = counting((eventId) => ({ event_id: eventId }));
  const query = () => rawEventQuery('@me:example.org', '!room:example.org', '$pinned', load);
  const answers = await Promise.all([client.fetchQuery(query()), client.fetchQuery(query())]);
  await client.fetchQuery(query());
  assert.deepEqual(asked, ['$pinned']);
  assert.deepEqual(answers, [{ event_id: '$pinned' }, { event_id: '$pinned' }]);
  client.clear();
});

test('an event that cannot be had is not asked for again at once', async () => {
  const client = new QueryClient();
  const { asked, load } = counting(() => new Error('not found'));
  const query = () => rawEventQuery('@me:example.org', '!room:example.org', '$gone', load);
  assert.equal(await client.fetchQuery(query()), null);
  assert.equal(await client.fetchQuery(query()), null);
  assert.deepEqual(asked, ['$gone']);
  client.clear();
});
