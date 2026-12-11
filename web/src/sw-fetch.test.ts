import { test } from 'node:test';
import assert from 'node:assert/strict';

import { RETRY_WAITS_MS, makeMediaFetch } from './sw-fetch';

const homeserver = 'https://matrix.example.org/_matrix/client/v1/media/thumbnail/example.org';

/** A homeserver that answers `status` to every request, counting them. */
const answering = (status: () => number) => {
  const sent: string[] = [];
  const send = async (target: string, init: RequestInit) => {
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    sent.push(target);
    return new Response(null, { status: status() });
  };
  return { sent, send };
};

test('a homeserver that cannot answer is asked again by one request, not by each', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = answering(() => 503);
  const fetchMedia = makeMediaFetch(server.send);
  const pictures = Array.from({ length: 50 }, (_, index) =>
    fetchMedia(`${homeserver}/picture-${index}`, {})
  );
  await RETRY_WAITS_MS.reduce(async (before, ms) => {
    await before;
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    t.mock.timers.tick(ms);
  }, Promise.resolve());
  const answers = await Promise.all(pictures);
  assert.ok(answers.every((answer) => answer.status === 503));
  assert.equal(server.sent.length, 50 + RETRY_WAITS_MS.length);
});

test('once the homeserver answers again, every waiting request goes again once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let status = 503;
  const server = answering(() => status);
  const fetchMedia = makeMediaFetch(server.send);
  const pictures = Array.from({ length: 10 }, (_, index) =>
    fetchMedia(`${homeserver}/picture-${index}`, {})
  );
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  status = 200;
  t.mock.timers.tick(RETRY_WAITS_MS[0]);
  const answers = await Promise.all(pictures);
  assert.ok(answers.every((answer) => answer.status === 200));
  assert.equal(server.sent.length, 10 + 1 + 9);
});

test('a picture the page gave up on is not sent again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = answering(() => 503);
  const fetchMedia = makeMediaFetch(server.send);
  const page = new AbortController();
  const picture = fetchMedia(`${homeserver}/gone`, { signal: page.signal });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  page.abort();
  const answer = await picture;
  assert.equal(answer.status, 503);
  t.mock.timers.tick(10_000);
  assert.equal(server.sent.length, 1);
});

test('a lost connection is sent again, an answer that is final is not', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const fetchMedia = makeMediaFetch(async () => {
    calls += 1;
    if (calls === 1) throw new TypeError('Failed to fetch');
    return new Response(null, { status: 404 });
  });
  const picture = fetchMedia(`${homeserver}/lost`, {});
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  t.mock.timers.tick(RETRY_WAITS_MS[0]);
  assert.equal((await picture).status, 404);
  assert.equal(calls, 2);
});
