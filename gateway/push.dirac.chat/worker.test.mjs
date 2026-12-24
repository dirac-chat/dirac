import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createWorker } from './worker.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const env = {
  FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
    project_id: 'test-project',
    client_email: 'push@test-project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    private_key_id: 'test-key',
  }),
};
const endpoint = 'https://push.example.test/_matrix/push/v1/notify';
const initialTime = Date.UTC(2026, 0, 1);
const device = {
  app_id: 'chat.dirac',
  pushkey: 'test-token',
  data: { tag: 'test-tag' },
};
const notification = {
  room_id: '!test:example.test',
  event_id: '$test-event',
  prio: 'low',
  counts: { unread: 2 },
  devices: [device],
  content: { body: 'Matrix body stays out of FCM' },
  sender: '@sender:example.test',
};

function setup(send = () => Response.json({ name: 'fcm-message' })) {
  const messages = [];
  const assertions = [];
  const waits = [];
  const logs = [];
  let timestamp = initialTime;
  const worker = createWorker({
    now: () => timestamp,
    pause: async (ms) => { waits.push(ms); },
    log: (event) => logs.push(event),
    fetcher: async (url, init) => {
      // As the Workers runtime does: it implements no other redirect mode.
      if (!['follow', 'manual', undefined].includes(init.redirect)) {
        throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
      }
      if (url === 'https://oauth2.googleapis.com/token') {
        assert.equal(init.method, 'POST');
        assert.equal(init.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
        const assertion = init.body.get('assertion');
        assertions.push(assertion);
        return Response.json({ access_token: `token-${assertions.length}`, expires_in: 3600 });
      }
      assert.equal(url, 'https://fcm.googleapis.com/v1/projects/test-project/messages:send');
      assert.equal(init.headers.authorization, `Bearer token-${assertions.length}`);
      const message = JSON.parse(init.body).message;
      messages.push(message);
      return send(message);
    },
  });
  return {
    worker,
    messages,
    assertions,
    waits,
    logs,
    advance: (seconds) => { timestamp += seconds * 1000; },
    notify: (payload = notification) => worker.fetch(
      new Request(endpoint, { method: 'POST', body: JSON.stringify({ notification: payload }) }), env,
    ),
  };
}

test('signs the OAuth assertion and refreshes the cached token before expiry', async () => {
  const { notify, assertions, advance } = setup();
  assert.equal((await notify()).status, 200);
  assert.equal((await notify()).status, 200);
  assert.equal(assertions.length, 1);

  const [header, claims, signature] = assertions[0].split('.');
  const decode = (part) => JSON.parse(Buffer.from(part, 'base64url'));
  assert.deepEqual(decode(header), { alg: 'RS256', typ: 'JWT', kid: 'test-key' });
  assert.deepEqual(decode(claims), {
    iss: 'push@test-project.iam.gserviceaccount.com',
    aud: 'https://oauth2.googleapis.com/token',
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    iat: initialTime / 1000,
    exp: initialTime / 1000 + 3600,
  });
  assert(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url')));
  advance(3540);
  assert.equal((await notify()).status, 200);
  assert.equal(assertions.length, 2);
});

test('sends a data-only envelope and matches priority and package for both apps', async () => {
  const { notify, messages } = setup();
  assert.deepEqual(await (await notify()).json(), { rejected: [] });
  assert.deepEqual(messages[0], {
    token: 'test-token',
    data: {
      v: '1',
      payload: JSON.stringify({ tag: 'test-tag', room_id: '!test:example.test', event_id: '$test-event', unread: 2 }),
    },
    // As long as FCM keeps one: it says nothing of a push that ran out.
    android: { priority: 'normal', restricted_package_name: 'chat.dirac', ttl: '2419200s' },
  });
  assert.equal((await notify({
    ...notification, prio: 'high', devices: [{ ...device, app_id: 'chat.dirac.dev' }],
  })).status, 200);
  assert.equal(messages[1].android.priority, 'high');
  assert.equal(messages[1].android.restricted_package_name, 'chat.dirac.dev');
});

test('delivers a count alone, zero or not, without waking the phone', async () => {
  const { notify, messages } = setup();
  const counts = { unread: 0 };
  assert.equal((await notify({ devices: [device], counts, room_id: notification.room_id })).status, 200);
  assert.deepEqual(JSON.parse(messages[0].data.payload), {
    tag: 'test-tag', room_id: notification.room_id, unread: 0,
  });
  assert.equal((await notify({ devices: [device], counts: {} })).status, 200);
  assert.deepEqual(JSON.parse(messages[1].data.payload), { tag: 'test-tag', unread: 0 });
  // Something is still unread; which room was read, no homeserver says.
  assert.equal((await notify({ devices: [device], counts: { unread: 2 } })).status, 200);
  assert.deepEqual(JSON.parse(messages[2].data.payload), { tag: 'test-tag', unread: 2 });
  // None wakes the phone, and the account's latest replaces the others.
  assert.equal(messages.length, 3);
  for (const { android } of messages) {
    assert.deepEqual(android, {
      priority: 'normal', restricted_package_name: 'chat.dirac', ttl: '2419200s', collapse_key: 'test-tag',
    });
  }
  const eventWithoutCounts = { ...notification, counts: undefined };
  assert.equal((await notify(eventWithoutCounts)).status, 200);
  assert.equal(JSON.parse(messages[3].data.payload).unread, undefined);
  assert.equal(messages[3].android.collapse_key, undefined);
  // Nothing at all to say.
  assert.equal((await notify({ devices: [device] })).status, 200);
  assert.equal(messages.length, 4);
});

test('wakes the phones of an account for its verification request, with nothing but the tag', async () => {
  const { notify, messages, logs } = setup();
  const answer = await notify({ devices: [device], wake: 'verification' });
  assert.equal(answer.status, 200);
  // A web client asks too, and no page may read the answer.
  assert.equal(answer.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(JSON.parse(messages[0].data.payload), { tag: 'test-tag', wake: 'verification' });
  assert.equal(messages[0].android.ttl, '600s');
  assert.equal(messages[0].android.priority, 'high');
  // One sent once the request ended waits until the phone next works.
  assert.equal((await notify({ devices: [device], wake: 'verification', prio: 'low' })).status, 200);
  assert.equal(messages.pop().android.priority, 'normal');
  // Nothing a caller adds reaches the phone, and nothing is logged.
  const dressed = { devices: [{ ...device, data: { ...device.data, title: 'Your account is at risk' } }],
    wake: 'verification', title: 'Your account is at risk', content: { body: 'Open example.test' } };
  assert.equal((await notify(dressed)).status, 200);
  assert.deepEqual(messages.pop().data, { v: '1', payload: JSON.stringify({ tag: 'test-tag', wake: 'verification' }) });
  assert.deepEqual(logs, []);
  // Nothing else goes by that name, nor with it.
  assert.equal((await notify({ devices: [device], wake: 'other' })).status, 400);
  assert.equal((await notify({ ...notification, wake: 'verification' })).status, 400);
  assert.equal(messages.length, 1);
});

test('returns only confirmed unregistered pushkeys to the homeserver', async () => {
  const invalid = 'old-token';
  const { notify } = setup((message) => message.token === invalid ? Response.json({
    error: { details: [
      { '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' },
    ] },
  }, { status: 404 }) : Response.json({ name: 'fcm-message' }));
  const response = await notify({ ...notification, devices: [device, { ...device, pushkey: invalid }] });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { rejected: [invalid] });
});

const unregistered = () => Response.json({
  error: { details: [
    { '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' },
  ] },
}, { status: 404 });

test('retries quota, 5xx and timeouts once before acknowledging successful delivery', async () => {
  const firstFailures = [
    () => new Response(null, { status: 429 }),
    () => new Response(null, { status: 503 }),
    () => new Response(null, { status: 408 }),
    () => { throw new DOMException('Timed out', 'TimeoutError'); },
  ];
  for (const fail of firstFailures) {
    let calls = 0;
    const { notify, waits, logs } = setup(() => calls++ === 0 ? fail() : new Response(null, { status: 200 }));
    const response = await notify();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { rejected: [] });
    assert.equal(calls, 2);
    assert.deepEqual(waits, [1000]);
    assert.deepEqual(logs, []);
  }
});

test('uses the retry result when FCM changes a transient failure to a permanent one', async () => {
  for (const [retry, rejected] of [
    [() => new Response(null, { status: 400 }), []],
    [unregistered, [device.pushkey]],
  ]) {
    let calls = 0;
    const { notify, logs } = setup(() => calls++ === 0 ? new Response(null, { status: 503 }) : retry());
    const response = await notify();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { rejected });
    assert.equal(calls, 2);
    assert.deepEqual(logs, []);
  }
});

test('asks the homeserver to retry if there was a transient failure and FCM accepted nothing', async () => {
  const { notify, messages, waits, logs } = setup(({ token }) => {
    if (token === 'old-token') return unregistered();
    if (token === 'wrong-sender') return new Response(null, { status: 403 });
    return new Response(null, { status: 503 });
  });
  const pushkeys = ['unavailable', 'old-token', 'wrong-sender'];
  const response = await notify({ ...notification, devices: pushkeys.map((pushkey) => ({ ...device, pushkey })) });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {});
  assert.deepEqual(messages.map(({ token }) => token), [...pushkeys, 'unavailable']);
  assert.deepEqual(waits, [1000]);
  assert.deepEqual(logs, []);
});

test('asks the homeserver to retry partial delivery and delivers to the recovered devices', async () => {
  let unavailable = true;
  const { notify, messages, waits, logs } = setup(({ token }) => {
    if (token === 'old-token') return unregistered();
    if (unavailable && token === 'quota') return new Response(null, { status: 429 });
    if (unavailable && token === 'network-error') throw new TypeError('network failure');
    return new Response(null, { status: 200 });
  });
  const pushkeys = ['good', 'quota', 'old-token', 'network-error'];
  const payload = { ...notification, devices: pushkeys.map((pushkey) => ({ ...device, pushkey })) };
  const response = await notify(payload);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {});
  assert.deepEqual(messages.slice(0, 4).map(({ token }) => token), pushkeys);
  assert.deepEqual(messages.slice(4).map(({ token }) => token).sort(), ['network-error', 'quota']);
  assert.deepEqual(waits, [1000, 1000]);
  assert.deepEqual(logs, [{ event: 'matrix_push_partial_delivery', delivered: 1, transientFailures: 2 }]);

  unavailable = false;
  const retry = await notify(payload);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { rejected: ['old-token'] });
  assert.deepEqual(messages.slice(6).map(({ token }) => token), pushkeys);

  const { observability } = JSON.parse(readFileSync(new URL('./wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(observability.enabled, true);
  assert.deepEqual(observability.logs, { enabled: true, invocation_logs: false });
  assert.equal(observability.traces.enabled, false);
});

test('acknowledges ambiguous or permanent FCM failures without retries or rejection', async () => {
  const statuses = { unauthorized: 401, foreign: 403, invalid: 400, 'unknown-token': 404 };
  const { notify, messages, waits, logs, assertions } = setup(({ token }) =>
    new Response(null, { status: statuses[token] ?? 200 }));
  const pushkeys = Object.keys(statuses);
  const response = await notify({
    ...notification,
    devices: pushkeys.map((pushkey) => ({ ...device, pushkey })),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { rejected: [] });
  assert.deepEqual(messages.map(({ token }) => token), pushkeys);
  assert.deepEqual(waits, []);
  assert.deepEqual(logs, []);
  assert.equal((await notify()).status, 200);
  assert.equal(assertions.length, 2, 'the OAuth token was invalidated on 401');
});

test('rejects unusable registrations without interrupting delivery to working devices', async () => {
  const { notify, messages } = setup();
  const unsupported = { ...device, app_id: 'unknown-app', pushkey: 'unsupported-token' };
  const oversizedPushkey = 'é'.repeat(257);
  const response = await notify({
    ...notification,
    devices: [
      unsupported,
      unsupported,
      { ...device, data: {}, pushkey: 'missing-tag' },
      { ...device, data: { tag: 'x'.repeat(257) }, pushkey: 'oversized-tag' },
      { ...device, pushkey: '' },
      { ...device, pushkey: oversizedPushkey },
      { ...device, pushkey: 123 },
      null,
      device,
      { ...device, data: {} },
    ],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    rejected: ['unsupported-token', 'missing-tag', 'oversized-tag', '', oversizedPushkey],
  });
  assert.deepEqual(messages.map(({ token }) => token), [device.pushkey]);
});

test('reports unusable registrations on badge-only requests without calling Google', async () => {
  const { notify, assertions, messages } = setup();
  const response = await notify({
    counts: { unread: 2 },
    devices: [{ ...device, pushkey: 'missing-tag', data: {} }],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { rejected: ['missing-tag'] });
  assert.deepEqual(assertions, []);
  assert.deepEqual(messages, []);
});

test('keeps a working registration when only the event payload is too large', async () => {
  const { notify, assertions } = setup();
  const response = await notify({
    ...notification,
    room_id: `!${'界'.repeat(1000)}`,
    event_id: `$${'界'.repeat(1000)}`,
    devices: [
      { ...device, app_id: 'unknown-app' },
      { ...device, app_id: 'unknown-app', pushkey: 'unsupported-token' },
      device,
    ],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { rejected: ['unsupported-token'] });
  assert.deepEqual(assertions, []);
  assert.equal((await notify()).status, 200);
});

test('reserves one OAuth subrequest and two attempts per supported device', async () => {
  const { notify, messages, assertions } = setup(() => new Response(null, { status: 503 }));
  const response = await notify({ ...notification, devices: Array(24).fill(device) });
  assert.equal(response.status, 502);
  assert.equal(messages.length, 48);
  assert.equal(assertions.length, 1);
});

test('allows a retry when OAuth fails before any device send', async () => {
  const worker = createWorker({ fetcher: () => new Response(null, { status: 503 }) });
  const result = await worker.fetch(new Request(endpoint, {
    method: 'POST', body: JSON.stringify({ notification }),
  }), env);
  assert.equal(result.status, 502);
  assert.deepEqual(await result.json(), {});
});

test('validates paths, methods, envelopes and sizes before talking to Google', async () => {
  const { worker, notify, assertions } = setup();
  assert.equal((await worker.fetch(new Request('https://push.example.test/other'), env)).status, 404);
  assert.equal((await worker.fetch(new Request(endpoint), env)).status, 405);
  const post = (body) => worker.fetch(new Request(endpoint, { method: 'POST', body }), env);
  assert.equal((await post('{')).status, 400);
  assert.equal((await post(' '.repeat(64 * 1024 + 1))).status, 413);
  assert.equal((await notify({ ...notification, counts: { unread: -1 } })).status, 400);
  assert.equal((await notify({ ...notification, devices: Array(25).fill(device) })).status, 400);
  assert.equal(assertions.length, 0);
});

function fakeLimiter(limit) {
  const counts = new Map();
  const keys = [];
  return {
    keys,
    async limit({ key }) {
      keys.push(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return { success: counts.get(key) <= limit };
    },
  };
}

const from = (address, payload = notification) => new Request(endpoint, {
  method: 'POST',
  headers: { 'cf-connecting-ip': address },
  body: JSON.stringify({ notification: payload }),
});

test('limits each connecting address on its own with 429 and Retry-After before reading the body', async () => {
  const { worker, messages, assertions } = setup();
  const ADDRESS_LIMITER = fakeLimiter(2);
  const limited = { ...env, ADDRESS_LIMITER };
  assert.equal((await worker.fetch(from('192.0.2.1'), limited)).status, 200);
  assert.equal((await worker.fetch(from('192.0.2.1'), limited)).status, 200);
  const refused = await worker.fetch(from('192.0.2.1', { devices: 'not read' }), limited);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get('retry-after'), '60');
  assert.deepEqual(await refused.json(), {});
  assert.equal((await worker.fetch(from('198.51.100.7'), limited)).status, 200);
  assert.deepEqual(ADDRESS_LIMITER.keys, ['192.0.2.1', '192.0.2.1', '192.0.2.1', '198.51.100.7']);
  assert.equal(messages.length, 3);
  assert.equal(assertions.length, 1);
  // Wrong paths and methods are refused before the limiter or any other work.
  assert.equal((await worker.fetch(new Request('https://push.example.test/'), limited)).status, 404);
  assert.equal((await worker.fetch(new Request(endpoint), limited)).status, 405);
  assert.equal(ADDRESS_LIMITER.keys.length, 4);
});

test('limits each pushkey across addresses and sends nothing in a refused request', async () => {
  const { worker, messages } = setup();
  const PUSHKEY_LIMITER = fakeLimiter(2);
  const limited = { ...env, PUSHKEY_LIMITER };
  const other = { ...device, pushkey: 'other-token' };
  for (const address of ['192.0.2.1', '198.51.100.7']) {
    assert.equal((await worker.fetch(from(address), limited)).status, 200);
  }
  const refused = await worker.fetch(from('203.0.113.9', { ...notification, devices: [other, device] }), limited);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get('retry-after'), '60');
  assert.equal(messages.length, 2);
  assert.equal((await worker.fetch(from('203.0.113.9', { ...notification, devices: [other] }), limited)).status, 200);
  assert.equal(messages.length, 3);
  // The limiter sees a SHA-256 of the pushkey, never the token itself.
  assert(PUSHKEY_LIMITER.keys.every((key) => /^[0-9a-f]{64}$/.test(key)));
  assert(!PUSHKEY_LIMITER.keys.includes(device.pushkey));
});

test('counts every message a request holds for a device, and refuses nothing for good', async () => {
  const { worker, messages } = setup();
  const PUSHKEY_LIMITER = fakeLimiter(5);
  const accounts = (count) => Array.from({ length: count }, (_, n) => ({ ...device, data: { tag: `tag-${n}` } }));
  const push = (count, more = {}) => worker.fetch(
    from('192.0.2.1', { ...notification, devices: accounts(count) }), { ...env, PUSHKEY_LIMITER, ...more },
  );
  assert.equal((await push(3)).status, 200);
  assert.equal(PUSHKEY_LIMITER.keys.length, 3);
  // Over the share: nothing goes out, and the homeserver tries again.
  assert.equal((await push(3)).status, 429);
  assert.equal(messages.length, 3);
  assert.equal((await push(3, { PUSHKEY_LIMITER: fakeLimiter(5) })).status, 200);
  assert.equal(messages.length, 6);
  // Of a wake, as many as the device has a share of.
  messages.length = 0;
  const wake = from('192.0.2.1', { wake: 'verification', devices: accounts(4) });
  assert.equal((await worker.fetch(wake, { ...env, WAKE_PUSHKEY_LIMITER: fakeLimiter(2) })).status, 200);
  assert.equal(messages.length, 2);
});

test('limits wakes far lower, per caller and per device, and takes nothing from messages', async () => {
  const { worker, messages } = setup();
  const limited = {
    ...env,
    ADDRESS_LIMITER: fakeLimiter(100),
    PUSHKEY_LIMITER: fakeLimiter(2),
    WAKE_ADDRESS_LIMITER: fakeLimiter(4),
    WAKE_PUSHKEY_LIMITER: fakeLimiter(2),
  };
  const wake = (address, ...pushkeys) => worker.fetch(from(address, {
    wake: 'verification', devices: pushkeys.map((pushkey) => ({ ...device, pushkey })),
  }), limited);
  assert.equal((await wake('192.0.2.1', 'one')).status, 200);
  assert.equal((await wake('192.0.2.2', 'one')).status, 200);
  // Over its share from any address; the account's other phone is woken still.
  assert.equal((await wake('192.0.2.3', 'one')).status, 429);
  messages.length = 0;
  assert.equal((await wake('192.0.2.3', 'one', 'two')).status, 200);
  assert.deepEqual(messages.map(({ token }) => token), ['two']);
  // Its messages come all the same.
  const event = { ...notification, devices: [{ ...device, pushkey: 'one' }] };
  assert.equal((await worker.fetch(from('192.0.2.3', event), limited)).status, 200);
  // One caller cannot go through many phones.
  for (const pushkey of ['three', 'four', 'five', 'six']) {
    assert.equal((await wake('198.51.100.7', pushkey)).status, 200);
  }
  assert.equal((await wake('198.51.100.7', 'seven')).status, 429);
  assert.equal((await worker.fetch(from('198.51.100.7'), limited)).status, 200);
  assert([...limited.WAKE_PUSHKEY_LIMITER.keys].every((key) => /^[0-9a-f]{64}$/.test(key)));
});

test('a missing or failing limiter lets push through', async () => {
  const { worker, messages } = setup();
  const broken = { limit: async () => { throw new Error('unavailable'); } };
  assert.equal((await worker.fetch(from('192.0.2.1'), { ...env, ADDRESS_LIMITER: broken, PUSHKEY_LIMITER: broken })).status, 200);
  assert.equal((await worker.fetch(from('192.0.2.1'), env)).status, 200);
  assert.equal(messages.length, 2);
});

test('configures the rate limiters with the period the Worker sends as Retry-After', () => {
  const { ratelimits } = JSON.parse(readFileSync(new URL('./wrangler.jsonc', import.meta.url), 'utf8'));
  assert.deepEqual(ratelimits, [
    { name: 'ADDRESS_LIMITER', namespace_id: '4101', simple: { limit: 600, period: 60 } },
    { name: 'PUSHKEY_LIMITER', namespace_id: '4102', simple: { limit: 120, period: 60 } },
    { name: 'WAKE_ADDRESS_LIMITER', namespace_id: '4103', simple: { limit: 30, period: 60 } },
    { name: 'WAKE_PUSHKEY_LIMITER', namespace_id: '4104', simple: { limit: 6, period: 60 } },
  ]);
});
