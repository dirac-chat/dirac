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
  )}&deviceId=${DEVICE}`,
  FrameRequest = Request,
  frameElement = {}
) => {
  const calls = [];
  const page = [];
  const nativeFetch = (input, init) => {
    calls.push({ input, init });
    let next = answers.shift();
    if (typeof next === 'function') next = next(input, init);
    if (next === undefined) return Promise.reject(new Error('no more answers'));
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
  const window = {
    fetch: nativeFetch,
    frameElement,
    stop: () => page.push('stop'),
    location: {
      search,
      href: `https://app.example.org/public/element-call/index.html${search}`,
      replace: (address) => page.push(address),
    },
  };
  const context = vm.createContext({
    window,
    Symbol,
    URL,
    URLSearchParams,
    Headers,
    Request: FrameRequest,
    TextDecoder,
    DOMException,
    JSON,
    Object,
    String,
    Array,
  });
  vm.runInContext(SCRIPT, context);
  return { fetch: window.fetch, calls, nativeFetch, page };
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

/** What a call of the native fetch sends: its address, terms and body. */
const sent = async ({ input, init }) => {
  const request = input instanceof Request ? input : new Request(input, init);
  return {
    url: request.url,
    method: request.method,
    credentials: request.credentials,
    redirect: request.redirect,
    contentType: request.headers.get('content-type'),
    body: await request.text(),
  };
};

/** The subscriber request's terms, as the script sends it. */
const isProtected = async (call, body = subscriber()[1].body) => {
  const what = await sent(call);
  assert.equal(what.credentials, 'omit');
  assert.equal(what.redirect, 'error');
  assert.equal(what.body, body, 'its body as Element Call made it');
  return what;
};

test("Element Call runs in the app's frame and gives way to the app outside it", () => {
  const framed = frame([]);
  assert.deepEqual(framed.page, [], 'left alone in the frame');
  assert.notEqual(framed.fetch, framed.nativeFetch);
  // In the frame it is left alone whatever its address says.
  assert.deepEqual(frame([], '').page, []);

  ['?roomId=!a:b&userId=@a:b&deviceId=A', '?x=1', ''].forEach((search) => {
    const alone = frame([], search, Request, null);
    assert.deepEqual(alone.page, ['stop', '/'], `outside the frame: ${search}`);
    assert.equal(alone.fetch, alone.nativeFetch);
  });
});

test('a service that answers the current request is asked nothing else', async () => {
  const token = json(200, { url: 'wss://sfu.example.net', jwt: 'jwt-modern' });
  const { fetch, calls } = frame([token]);
  const [url, init] = subscriber();
  assert.equal(await fetch(url, init), token);
  assert.equal(calls.length, 1);
  const what = await isProtected(calls[0]);
  assert.equal(what.url, url);
  assert.equal(what.contentType, 'application/json');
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
  assert.equal(refused.calls[1].input, `${SERVICE}/sfu/get`);
  const failure = new TypeError('Failed to fetch');
  const failing = frame([failure, new TypeError('again')]);
  await assert.rejects(failing.fetch(...subscriber()), (error) => error === failure);
  // The fallback was asked, and its failure is not what Element Call sees.
  assert.equal(failing.calls.length, 2);
  assert.equal(failing.calls[1].input, `${SERVICE}/sfu/get`);
  const failingThenRefused = frame([failure, json(500, {})]);
  await assert.rejects(failingThenRefused.fetch(...subscriber()), (error) => error === failure);
  assert.equal(failingThenRefused.calls.length, 2);
  assert.equal(failingThenRefused.calls[1].input, `${SERVICE}/sfu/get`);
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
  assert.ok(cancelled.calls.length <= 1);
  // Canceled as the first answer arrives: nothing more either.
  const aborting = new AbortController();
  const later = frame([
    () => {
      aborting.abort();
      return json(404, {});
    },
  ]);
  await assert.rejects(
    later.fetch(...subscriber({}, aborting.signal)),
    (error) => error.name === 'AbortError'
  );
  assert.equal(later.calls.length, 1, 'aborted only once the first request was made');
  // And as a failed first request comes back.
  const failingLater = new AbortController();
  const failedLater = frame([
    () => {
      failingLater.abort();
      return new TypeError('Failed to fetch');
    },
  ]);
  await assert.rejects(failedLater.fetch(...subscriber({}, failingLater.signal)));
  assert.equal(failedLater.calls.length, 1);
  // The canceling goes with the second request.
  const live = new AbortController();
  const passed = frame([json(404, {}), json(200, { url: 'wss://x', jwt: 'y' })]);
  await passed.fetch(...subscriber({}, live.signal));
  assert.equal(passed.calls[1].init.signal.aborted, false);
  live.abort();
  assert.equal(passed.calls[1].init.signal.aborted, true);
});

test('anything but a POST, and any other POST, passes through as the one request its arguments make', async () => {
  for (const [url, init] of [
    [`${SERVICE}/get_token`, { ...subscriber()[1], method: 'GET', body: undefined }],
    [`${SERVICE}/get_token`, undefined],
    [new Request(`${SERVICE}/get_token`), undefined],
  ]) {
    const answer = json(404, {});
    const { fetch, calls } = frame([answer]);
    assert.equal(await fetch(url, init), answer);
    assert.equal(calls.length, 1);
    const what = await sent(calls[0]);
    assert.equal(what.url, `${SERVICE}/get_token`);
    assert.equal(what.method, 'GET');
    assert.equal(what.credentials, 'same-origin', 'its own terms');
  }
  const posts = [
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
    [`${SERVICE}/get_token`, { ...subscriber()[1], body: 'not json' }],
    ['https://example.org/anything', { method: 'post' }],
  ];
  for (const [url, init] of posts) {
    const answer = json(404, {});
    const { fetch, calls } = frame([answer]);
    assert.equal(await fetch(url, init), answer);
    assert.equal(calls.length, 1, `${url} ${init?.body}`);
    const what = await sent(calls[0]);
    assert.equal(what.url, url);
    assert.equal(what.credentials, 'same-origin', 'its own terms');
    assert.equal(what.redirect, 'follow');
    assert.equal(what.body, init.body ?? '');
  }
});

test('a POST whose body is too large to check is refused, never sent', async () => {
  const [url, init] = subscriber();
  // A subscriber request can be larger than the script reads.
  const padded = JSON.parse(init.body);
  padded.member.id = 'x'.repeat(70_000);
  for (const body of [JSON.stringify(padded), new Blob([JSON.stringify(padded)])]) {
    const big = frame([json(200, {})]);
    await assert.rejects(big.fetch(url, { ...init, body }), /too large/);
    assert.equal(big.calls.length, 0);
  }
});

test('the arguments are read once: the method checked is the method sent', async () => {
  const [url, init] = subscriber();
  for (const first of ['GET', 'POST']) {
    let reads = 0;
    const options = {
      ...init,
      body: undefined,
      get method() {
        reads += 1;
        return reads === 1 ? first : first === 'GET' ? 'POST' : 'GET';
      },
    };
    if (first === 'POST') options.body = init.body;
    const { fetch, calls } = frame([json(200, { url: 'wss://x', jwt: 'y' })]);
    await fetch(url, options);
    assert.equal(reads, 1, 'read once');
    const what = await sent(calls[0]);
    assert.equal(what.method, first);
    if (what.method === 'POST') {
      assert.equal(what.credentials, 'omit');
      assert.equal(what.redirect, 'error');
    }
  }
});

test('a Request from another realm is read as its own method says', async () => {
  // The frame's Request is not the one the request was made with, so it is
  // no instance of it.
  class FrameRequest extends Request {}
  const [url, init] = subscriber();
  const foreign = new Request(url, init);
  const older = json(200, { url: 'wss://x', jwt: 'y' });
  const { fetch, calls } = frame([json(404, {}), older], undefined, FrameRequest);
  assert.equal(await fetch(foreign), older);
  await isProtected(calls[0]);
});

test('a subscriber request in any form is protected', async () => {
  const [url, init] = subscriber();
  const bytes = new TextEncoder().encode(init.body);
  const forms = [
    ['a Request', () => [new Request(url, init)]],
    [
      'a Request with options',
      () => [new Request(url, { ...init, method: 'PUT' }), { method: 'POST' }],
    ],
    ['a Blob', () => [url, { ...init, body: new Blob([init.body]) }]],
    ['an ArrayBuffer', () => [url, { ...init, body: bytes.buffer.slice(0) }]],
    ['a typed array', () => [url, { ...init, body: new Uint8Array(bytes) }]],
    [
      'a stream',
      () => [
        url,
        {
          ...init,
          duplex: 'half',
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(bytes.slice(0, 10));
              controller.enqueue(bytes.slice(10));
              controller.close();
            },
          }),
        },
      ],
    ],
    // Turned into text once, as fetch turns it: what is checked is sent.
    [
      'an object that turns into the body',
      () => {
        let turns = 0;
        return [
          url,
          {
            ...init,
            body: {
              toString() {
                turns += 1;
                return turns === 1 ? init.body : '{}';
              },
            },
          },
        ];
      },
    ],
  ];
  for (const [form, args] of forms) {
    const older = json(200, { url: 'wss://x', jwt: 'y' });
    const { fetch, calls } = frame([json(404, {}), older]);
    assert.equal(await fetch(...args()), older, form);
    assert.equal(calls.length, 2, form);
    await isProtected(calls[0]);
    assert.equal(calls[1].input, `${SERVICE}/sfu/get`, form);
  }
});

test('a subscriber request the script cannot make, copy or read is refused', async () => {
  // A copy that cannot be made with its terms.
  const OriginalRequest = Request;
  globalThis.Request = class extends OriginalRequest {
    constructor(input, init) {
      if (input instanceof OriginalRequest && init?.credentials === 'omit') {
        throw new TypeError('no copy');
      }
      super(input, init);
    }
  };
  try {
    // The frame's script holds the Request it was given; a subclass stands in
    // for an engine whose copy throws.
    const failing = frame([json(200, {})]);
    await assert.rejects(failing.fetch(...subscriber()), /no copy/);
    assert.equal(failing.calls.length, 0, 'never sent without its terms');
  } finally {
    globalThis.Request = OriginalRequest;
  }
  // A body that fails as it is read.
  const broken = frame([json(200, {})]);
  const stream = new ReadableStream({
    pull(controller) {
      controller.error(new Error('broken body'));
    },
  });
  await assert.rejects(
    broken.fetch(subscriber()[0], { ...subscriber()[1], duplex: 'half', body: stream }),
    /broken body/
  );
  assert.equal(broken.calls.length, 0);
});

test('a subscriber request at any other address is protected but not offered elsewhere', async () => {
  // Element Call appends `/get_token` to the service's address as text: with
  // a query or a fragment there, the path does not end in it; an empty
  // query or fragment is one too.
  for (const url of [
    `${SERVICE}?v=1/get_token`,
    `${SERVICE}#part/get_token`,
    `${SERVICE}/get_token?v=1`,
    `${SERVICE}/get_token?`,
    `${SERVICE}/get_token#`,
    `${SERVICE}/get_token/`,
    `${SERVICE}/sfu/get`,
    'https://elsewhere.example.net/anything',
  ]) {
    const answer = json(404, {});
    const { fetch, calls } = frame([answer]);
    assert.equal(await fetch(url, subscriber()[1]), answer, url);
    assert.equal(calls.length, 1, url);
    assert.equal((await isProtected(calls[0])).url, new Request(url).url);
  }
  // Nor with headers that do not say JSON, at the service's own address.
  for (const headers of [{ 'Content-Type': 'text/plain' }, undefined]) {
    const answer = json(404, {});
    const { fetch, calls } = frame([answer]);
    const init = { ...subscriber()[1], headers };
    assert.equal(await fetch(subscriber()[0], init), answer);
    assert.equal(calls.length, 1);
    await isProtected(calls[0]);
  }
  // A failed request there is not tried elsewhere either.
  for (const url of [`${SERVICE}?v=1/get_token`, `${SERVICE}/get_token?`]) {
    const failure = new TypeError('Failed to fetch');
    const failing = frame([failure]);
    await assert.rejects(failing.fetch(url, subscriber()[1]), (e) => e === failure);
    assert.equal(failing.calls.length, 1, url);
  }
});

test('headers are read once, as fetch reads them, and never changed', async () => {
  // Pairs, a Headers object and a one-time iterable say JSON as well as a
  // plain object.
  function* once() {
    yield ['Content-Type', 'application/json'];
  }
  for (const headers of [
    [['content-type', 'application/json; charset=utf-8']],
    new Headers({ 'Content-Type': 'application/json' }),
    once(),
  ]) {
    const { fetch, calls } = frame([json(404, {}), json(200, { url: 'wss://x', jwt: 'y' })]);
    await fetch(subscriber()[0], { ...subscriber()[1], headers });
    assert.equal(calls.length, 2);
    assert.match((await sent(calls[0])).contentType, /^application\/json/);
  }
  // A one-time iterable of headers on another request is read once, and the
  // request goes with them.
  const other = frame([json(200, {})]);
  await other.fetch('https://example.org/get_token', {
    method: 'POST',
    headers: once(),
    body: '{"a":1}',
  });
  assert.equal((await sent(other.calls[0])).contentType, 'application/json');
  // Headers that native fetch refuses are refused as it refuses them, and
  // offered nowhere.
  const bad = { method: 'POST', headers: { 'bad header': 'x' }, body: subscriber()[1].body };
  const refused = frame([json(200, { url: 'wss://x', jwt: 'y' })]);
  const result = refused.fetch(subscriber()[0], bad);
  assert.equal(typeof result.then, 'function', 'a promise, as fetch gives');
  await assert.rejects(result, TypeError);
  assert.equal(refused.calls.length, 0);
  // Options whose reading throws are refused the same way.
  const throwing = {
    method: 'POST',
    body: subscriber()[1].body,
    get headers() {
      throw new Error('no headers here');
    },
  };
  const thrown = frame([json(200, {})]);
  await assert.rejects(thrown.fetch(subscriber()[0], throwing), /no headers here/);
  assert.equal(thrown.calls.length, 0);
});

test('a frame without its room, account or device changes nothing', async () => {
  const { fetch, nativeFetch } = frame([], '?roomId=x');
  assert.equal(fetch, nativeFetch);
});
