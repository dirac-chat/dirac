import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchThroughRefusal } from './browserDownload';

/** A site that answers with `answers` in turn, then 200. */
const site = (answers: (number | Error | Response)[]) => {
  const waits: number[] = [];
  let asked = 0;
  return {
    waits,
    asked: () => asked,
    options: {
      fetchImpl: async () => {
        const answer = answers[asked] ?? 200;
        asked += 1;
        if (answer instanceof Error) throw answer;
        return answer instanceof Response ? answer : new Response('x', { status: answer });
      },
      pause: async (ms: number) => {
        waits.push(ms);
      },
    },
  };
};

test('a download refused for a moment is asked for again', async () => {
  const busy = site([429, 502, 503, 504]);
  assert.equal((await fetchThroughRefusal('https://a.example/x', {}, busy.options)).status, 200);
  assert.deepEqual(busy.waits, [1_000, 2_000, 4_000, 8_000]);
  const told = site([new Response('', { status: 429, headers: { 'Retry-After': '20' } })]);
  await fetchThroughRefusal('https://a.example/x', {}, told.options);
  assert.deepEqual(told.waits, [20_000]);
  const slow = site([408, 522, 524]);
  assert.equal((await fetchThroughRefusal('https://a.example/x', {}, slow.options)).status, 200);
});

test('a download refused for good, or for too long, answers the refusal', async () => {
  const gone = site([404]);
  assert.equal((await fetchThroughRefusal('https://a.example/x', {}, gone.options)).status, 404);
  assert.equal(gone.asked(), 1);
  const down = site(Array(100).fill(503));
  assert.equal((await fetchThroughRefusal('https://a.example/x', {}, down.options)).status, 503);
  assert.ok(down.waits.reduce((sum, ms) => sum + ms, 0) <= 60_000);
});

test('a refusal the page cannot read is asked again of the homeserver alone', async () => {
  const unread = new TypeError('Failed to fetch');
  const homeserver = site([unread, unread]);
  const options = { ...homeserver.options, ofHomeserver: true };
  assert.equal((await fetchThroughRefusal('https://a.example/x', {}, options)).status, 200);
  const linked = site([unread]);
  await assert.rejects(fetchThroughRefusal('https://b.example/x', {}, linked.options), TypeError);
  assert.equal(linked.asked(), 1);
});

test('a canceled download is not asked for again', async () => {
  const controller = new AbortController();
  const busy = site(Array(5).fill(429));
  const pause = async () => controller.abort();
  await assert.rejects(
    fetchThroughRefusal(
      'https://a.example/x',
      { signal: controller.signal },
      { ...busy.options, pause }
    ),
    { name: 'AbortError' }
  );
  assert.equal(busy.asked(), 1);
});
