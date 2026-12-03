// node --test web/element-call/legacy-jwt.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SCRIPT = readFileSync(new URL('./legacy-jwt.js', import.meta.url), 'utf8');
const ROOM = '!call:hs.example.org';
const USER = '@alice:hs.example.org';
const DEVICE = 'ALICEDEVICE';
const SERVICE = 'https://jwt.example.net/livekit/jwt';
const OPENID = {
  access_token: 'openid-access',
  token_type: 'Bearer',
  matrix_server_name: 'hs.example.org',
  expires_in: 3600,
};

/**
 * Runs the script in a frame whose `fetch` answers with `answers` in turn
 * (a Response, or an Error to reject with); gives the frame's `fetch` and the
 * calls the native one got.
 */
const frame = (
  answers,
  search = `?roomId=${encodeURIComponent(ROOM)}&userId=${encodeURIComponent(
    USER
  )}&deviceId=${DEVICE}`
) => {
  const calls = [];
  const nativeFetch = (input, init) => {
    calls.push({ input, init });
    const next = answers.shift();
    if (next === undefined) return Promise.reject(new Error('no more answers'));
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
  const window = {
    fetch: nativeFetch,
    location: { search, href: `https://app.example.org/public/element-call/index.html${search}` },
  };
  const context = vm.createContext({
    window,
    URL,
    URLSearchParams,
    Headers,
    DOMException,
    JSON,
    Object,
    String,
    Array,
  });
  vm.runInContext(SCRIPT, context);
  return { fetch: window.fetch, calls, nativeFetch };
};

/** Element Call 0.29's direct subscriber request, as it sends it. */
const subscriber = (overrides = {}, signal = undefined) => [
  `${SERVICE}/get_token`,
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      room_id: ROOM,
      slot_id: 'm.call#ROOM',
      openid_token: OPENID,
      member: { id: 'member-1', claimed_user_id: USER, claimed_device_id: DEVICE },
      ...overrides,
    }),
    signal,
  },
];

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

test('a service that answers the current request is asked nothing else', async () => {
  const token = json(200, { url: 'wss://sfu.example.net', jwt: 'jwt-modern' });
  const { fetch, calls } = frame([token]);
  const [url, init] = subscriber();
  assert.equal(await fetch(url, init), token);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, url);
  assert.equal(calls[0].init.body, init.body, 'sent as Element Call made it');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.redirect, 'error');
});

for (const status of [404, 405]) {
  test(`a service that answers ${status} is offered the same token once at /sfu/get beside it`, async () => {
    const older = json(200, { url: 'wss://sfu.example.net', jwt: 'jwt-legacy' });
    const { fetch, calls } = frame([json(status, {}), older]);
    assert.equal(await fetch(...subscriber()), older, 'its answer goes back unchanged');
    assert.equal(calls.length, 2);
    // The mounted path is kept; only the last component changes.
    assert.equal(calls[1].input, `${SERVICE}/sfu/get`);
    assert.deepEqual(JSON.parse(calls[1].init.body), {
      room: ROOM,
      openid_token: OPENID,
      device_id: DEVICE,
    });
    assert.equal(calls[1].init.method, 'POST');
    assert.equal(JSON.stringify(calls[1].init.headers), '{"Content-Type":"application/json"}');
    assert.equal(calls[1].init.credentials, 'omit');
    assert.equal(calls[1].init.redirect, 'error');
  });
}

test('a request that fails, as at a service without cross-origin answers for the route, falls back too', async () => {
  const older = json(200, { url: 'wss://sfu.example.net', jwt: 'jwt-legacy' });
  const { fetch, calls } = frame([new TypeError('Failed to fetch'), older]);
  assert.equal(await fetch(...subscriber()), older);
  assert.equal(calls[1].input, `${SERVICE}/sfu/get`);
});

test('when both refuse, Element Call gets the first answer, or the first failure', async () => {
  const notFound = json(404, {});
  const refused = frame([notFound, json(401, {})]);
  assert.equal(await refused.fetch(...subscriber()), notFound);
  assert.equal(refused.calls.length, 2);
  const failure = new TypeError('Failed to fetch');
  const failing = frame([failure, new TypeError('again')]);
  await assert.rejects(failing.fetch(...subscriber()), (error) => error === failure);
  const failingThenRefused = frame([failure, json(500, {})]);
  await assert.rejects(failingThenRefused.fetch(...subscriber()), (error) => error === failure);
});

test('any other answer of the service is its answer: no second request', async () => {
  for (const status of [400, 401, 403, 429, 500, 502]) {
    const answer = json(status, {});
    const { fetch, calls } = frame([answer]);
    assert.equal(await fetch(...subscriber()), answer);
    assert.equal(calls.length, 1, `${status}`);
  }
});

test('a cancelled request is not made again', async () => {
  const controller = new AbortController();
  controller.abort();
  const abort = new DOMException('aborted', 'AbortError');
  const cancelled = frame([abort]);
  await assert.rejects(cancelled.fetch(...subscriber({}, controller.signal)));
  assert.equal(cancelled.calls.length, 1);
  // Cancelled after the first answer: nothing more either.
  const later = frame([json(404, {})]);
  await assert.rejects(later.fetch(...subscriber({}, controller.signal)));
  assert.equal(later.calls.length, 1);
  // The signal goes with the second request.
  const live = new AbortController();
  const passed = frame([json(404, {}), json(200, { url: 'wss://x', jwt: 'y' })]);
  await passed.fetch(...subscriber({}, live.signal));
  assert.equal(passed.calls[1].init.signal, live.signal);
});

test('every other request passes through untouched', async () => {
  const cases = [
    // The homeserver's route of the same name, with its own body.
    [
      'https://hs.example.org/_matrix/client/v1/rtc/livekit/get_token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'wss://sfu',
          server_name: 'hs',
          room_id: ROOM,
          slot_id: 'm.call#ROOM',
          member_id: 'm',
        }),
      },
    ],
    subscriber({ room_id: '!other:hs.example.org' }),
    subscriber({ slot_id: 'm.call#other' }),
    subscriber({ member: { id: 'm', claimed_user_id: USER, claimed_device_id: 'OTHER' } }),
    subscriber({
      member: { id: 'm', claimed_user_id: '@bob:hs.example.org', claimed_device_id: DEVICE },
    }),
    subscriber({ extra: 1 }),
    subscriber({ openid_token: 'not an object' }),
    [`${SERVICE}/sfu/get`, subscriber()[1]],
    [`${SERVICE}/get_token/`, subscriber()[1]],
    [`${SERVICE}/get_token`, { ...subscriber()[1], method: 'GET' }],
    [`${SERVICE}/get_token`, { ...subscriber()[1], headers: { 'Content-Type': 'text/plain' } }],
    [`${SERVICE}/get_token`, { ...subscriber()[1], body: 'not json' }],
    [`${SERVICE}/get_token`, undefined],
    ['https://example.org/anything', { method: 'POST' }],
  ];
  for (const [url, init] of cases) {
    const answer = json(404, {});
    const { fetch, calls } = frame([answer]);
    assert.equal(await fetch(url, init), answer);
    assert.equal(calls.length, 1, `${url} ${init?.body}`);
    assert.equal(calls[0].input, url);
    assert.equal(calls[0].init, init, 'the very same options');
  }
  // A Request object is never read.
  const request = new Request(`${SERVICE}/get_token`, subscriber()[1]);
  const { fetch, calls } = frame([json(404, {})]);
  await fetch(request);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, request);
});

test('a frame without its room, account or device changes nothing', async () => {
  const { fetch, nativeFetch } = frame([], '?roomId=x');
  assert.equal(fetch, nativeFetch);
});
