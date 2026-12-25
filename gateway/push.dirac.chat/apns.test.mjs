import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import { createWorker } from './worker.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const { privateKey: googleKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const APNS_KEY_JSON = JSON.stringify({
  key_id: 'KEY1234567',
  team_id: 'TEAM123456',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});
const FCM_SERVICE_ACCOUNT_JSON = JSON.stringify({
  project_id: 'test-project',
  client_email: 'push@test-project.iam.gserviceaccount.com',
  private_key: googleKey.export({ type: 'pkcs8', format: 'pem' }),
  private_key_id: 'test-key',
});
const env = { APNS_KEY_JSON, FCM_SERVICE_ACCOUNT_JSON };
const start = Date.UTC(2026, 0, 1, 0, 10) / 1000;
const token = (n) => n.toString(16).padStart(64, '0');
const phone = { app_id: 'chat.dirac.ios', pushkey: token(1), data: { tag: 'test-tag' } };
const android = { app_id: 'chat.dirac', pushkey: 'android-token', data: { tag: 'other-tag' } };
const event = {
  room_id: '!test:example.test',
  event_id: '$test-event',
  prio: 'high',
  counts: { unread: 2 },
  devices: [phone],
  content: { body: 'Matrix body stays out' },
  sender: '@sender:example.test',
  room_name: 'Room name stays out',
};
const collapse = (...parts) => createHash('sha256').update(parts.join('\n')).digest('base64url');
const refusal = (status, reason) => Response.json({ reason }, { status });

function setup(answer = () => new Response(null, { status: 200 }), secrets = env) {
  const sent = [];
  const google = [];
  const waits = [];
  const logs = [];
  let seconds = start;
  const worker = createWorker({
    now: () => seconds * 1000,
    pause: async (ms) => { waits.push(ms); },
    log: (entry) => logs.push(entry),
    fetcher: async (url, init) => {
      assert.equal(init.redirect, 'manual', 'Workers know no other mode that stops');
      if (new URL(url).hostname.endsWith('googleapis.com')) {
        google.push(url);
        return Response.json({ access_token: 'google', expires_in: 3600, name: 'message' });
      }
      assert.equal(init.method, 'POST');
      const { host, pathname } = new URL(url);
      const { authorization, ...headers } = init.headers;
      const push = { host, pathname, authorization, headers, body: JSON.parse(init.body) };
      sent.push(push);
      return answer(push, sent.length);
    },
  });
  return {
    sent, google, waits, logs, advance: (by) => { seconds += by; },
    notify: async (notification = event) => {
      const response = await worker.fetch(new Request('https://push.example.test/_matrix/push/v1/notify', {
        method: 'POST', body: JSON.stringify({ notification }),
      }), secrets);
      return { status: response.status, body: await response.json() };
    },
  };
}

test('tells the phone of a message with the app’s own words, and names no person or room name', async () => {
  const { notify, sent, google, logs } = setup();
  assert.deepEqual(await notify(), { status: 200, body: { rejected: [] } });
  const [{ host, pathname, headers, body }] = sent;
  assert.equal(host, 'api.push.apple.com');
  assert.equal(pathname, `/3/device/${phone.pushkey}`);
  assert.deepEqual(headers, {
    'apns-topic': 'chat.dirac',
    'apns-push-type': 'alert',
    'apns-priority': '10',
    'apns-expiration': String(start + 86_400),
    'apns-collapse-id': collapse('test-tag', event.room_id, event.event_id),
    'content-type': 'application/json',
  });
  assert.deepEqual(body, {
    aps: {
      alert: { 'loc-key': 'New message or invitation' },
      sound: 'default',
      badge: 2,
      'thread-id': event.room_id,
      'content-available': 1,
    },
    v: 1, tag: 'test-tag', room_id: event.room_id, event_id: event.event_id, unread: 2,
  });
  assert.deepEqual(google, [], 'no call to Google for an iPhone');
  assert.deepEqual(logs, []);
});

test('takes the app and the environment from the pusher', async () => {
  const { notify, sent } = setup();
  await notify({
    ...event,
    devices: [{ ...phone, app_id: 'chat.dirac.dev.ios', data: { tag: 't', environment: 'sandbox' } },
      { ...phone, data: { tag: 't', environment: 'production' } }],
  });
  // Both go out at once, in no order.
  assert.deepEqual(sent.map(({ host, headers }) => [host, headers['apns-topic']]).sort(), [
    ['api.push.apple.com', 'chat.dirac'], ['api.sandbox.push.apple.com', 'chat.dirac.dev'],
  ]);
});

test('makes no sound for a message of low priority', async () => {
  const { notify, sent } = setup();
  await notify({ ...event, prio: 'low' });
  assert.equal(sent[0].headers['apns-priority'], '5');
  assert.equal(sent[0].body.aps.sound, undefined);
  assert.deepEqual(sent[0].body.aps.alert, { 'loc-key': 'New message or invitation' });
});

test('sets the number alone, and lets only that all is read take a waiting message’s place', async () => {
  const { notify, sent } = setup();
  await notify({ devices: [phone], counts: { unread: 3 } });
  await notify({ devices: [phone], counts: {} });
  assert.deepEqual(sent.map(({ headers, body }) => [
    headers['apns-push-type'], headers['apns-priority'], headers['apns-expiration'], body,
  ]), [
    ['alert', '5', '0', { aps: { badge: 3, 'content-available': 1 }, v: 1, tag: 'test-tag', unread: 3 }],
    ['alert', '5', String(start + 86_400), { aps: { badge: 0, 'content-available': 1 }, v: 1, tag: 'test-tag', unread: 0 }],
  ]);
  assert.equal(sent[0].headers['apns-collapse-id'], sent[1].headers['apns-collapse-id']);
});

test('leaves the number to an app with several accounts', async () => {
  const { notify, sent } = setup();
  const devices = [{ ...phone, data: { tag: 'test-tag', badge: false } }];
  await notify({ ...event, devices });
  assert.equal('badge' in sent[0].body.aps, false);
  assert.equal(sent[0].body.unread, 2);
  await notify({ devices, counts: { unread: 3 } });
  assert.equal(sent[1].headers['apns-push-type'], 'background');
  assert.deepEqual(sent[1].body.aps, { 'content-available': 1 });
});

test('makes no sound for a device that asks for none', async () => {
  const { notify, sent } = setup();
  await notify({ ...event, devices: [{ ...phone, data: { tag: 'test-tag', sound: false } }] });
  assert.equal('sound' in sent[0].body.aps, false);
  assert.equal(sent[0].headers['apns-priority'], '10');
});

test('wakes the app for a verification request without showing anything', async () => {
  const { notify, sent } = setup();
  await notify({ devices: [phone], wake: 'verification' });
  const [{ headers, body }] = sent;
  assert.equal(headers['apns-push-type'], 'background');
  assert.equal(headers['apns-priority'], '5');
  assert.equal(headers['apns-expiration'], String(start + 600));
  assert.deepEqual(body, { aps: { 'content-available': 1 }, v: 1, tag: 'test-tag', wake: 'verification' });
});

test('signs one token for each half hour, and again when Apple calls it old', async () => {
  const answers = [];
  const { notify, sent, advance } = setup(() => answers.shift() ?? new Response(null, { status: 200 }));
  await notify();
  const [header, claims, signature] = sent[0].authorization.replace(/^bearer /, '').split('.');
  const read = (part) => JSON.parse(Buffer.from(part, 'base64url'));
  assert.deepEqual(read(header), { alg: 'ES256', kid: 'KEY1234567' });
  // The half hour's start, whichever instance of the Worker signs.
  assert.deepEqual(read(claims), { iss: 'TEAM123456', iat: start - 600 });
  assert(verify('sha256', Buffer.from(`${header}.${claims}`),
    { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
  advance(1199);
  await notify();
  assert.equal(sent[1].authorization, sent[0].authorization);
  advance(1);
  await notify();
  assert.notEqual(sent[2].authorization, sent[0].authorization);
  answers.push(refusal(403, 'ExpiredProviderToken'));
  assert.equal((await notify()).status, 200);
  assert.equal(sent.length, 5);
  assert.notEqual(sent[4].authorization, sent[3].authorization);
});

test('tells the homeserver of tokens that are gone or not this app’s, and of no others', async () => {
  const answers = {
    [token(1)]: refusal(410, 'Unregistered'), [token(2)]: refusal(410, 'ExpiredToken'),
    [token(3)]: refusal(400, 'BadDeviceToken'), [token(4)]: refusal(400, 'DeviceTokenNotForTopic'),
    [token(5)]: refusal(413, 'PayloadTooLarge'),
  };
  const { notify, sent, waits, logs } = setup(({ pathname }) =>
    answers[pathname.split('/').pop()] ?? new Response(null, { status: 200 }));
  const answer = await notify({
    ...event, devices: [1, 2, 3, 4, 5, 6].map((n) => ({ ...phone, pushkey: token(n) })),
  });
  assert.deepEqual(answer, { status: 200, body: { rejected: [1, 2, 3, 4].map(token) } });
  assert.equal(sent.length, 6);
  assert.deepEqual(waits, []);
  assert.deepEqual(logs, []);
});

test('tries once more after what may pass, then leaves it to the homeserver', async () => {
  const { notify, waits } = setup((_, count) => (count === 1 ? refusal(503, 'Shutdown') : new Response(null, { status: 200 })));
  assert.equal((await notify()).status, 200);
  assert.deepEqual(waits, [1000]);
  for (const answer of [() => refusal(429, 'TooManyRequests'), () => refusal(500, 'InternalServerError'),
    () => { throw new TypeError('no connection'); }]) {
    const failing = setup(answer);
    assert.deepEqual(await failing.notify(), { status: 502, body: {} });
    assert.equal(failing.sent.length, 2);
  }
});

test('keeps the registration when Apple refuses the gateway, and logs only the reason', async () => {
  for (const [status, reason] of [[403, 'InvalidProviderToken'], [403, 'BadEnvironmentKeyIdInToken'], [400, 'TopicDisallowed']]) {
    const { notify, sent, logs } = setup(() => refusal(status, reason));
    assert.deepEqual(await notify(), { status: 502, body: {} });
    assert.equal(sent.length, 1, 'a second try would change nothing');
    assert.deepEqual(logs, [{ event: 'apns_refused', status, reason }]);
  }
  const { notify, logs } = setup(() => Response.json({ reason: `x ${phone.pushkey}` }, { status: 400 }));
  await notify();
  assert.deepEqual(logs, [{ event: 'apns_refused', status: 400, reason: 'unknown' }]);
});

test('refuses registrations Apple could never reach', async () => {
  const { notify, sent } = setup();
  const devices = [
    { ...phone, pushkey: 'not-hex' }, { ...phone, pushkey: token(1).slice(1) },
    { ...phone, pushkey: `${token(2)}/../${token(3)}` },
    { ...phone, pushkey: token(4), data: { tag: 't', environment: 'elsewhere' } },
    { ...phone, pushkey: token(5), data: {} },
  ];
  const { status, body } = await notify({ ...event, devices });
  assert.equal(status, 200);
  assert.deepEqual(body.rejected, devices.map(({ pushkey }) => pushkey));
  assert.deepEqual(sent, []);
});

test('skips an event too large for Apple without giving up the registration', async () => {
  const { notify, sent } = setup();
  const answer = await notify({ ...event, room_id: `!${'界'.repeat(1000)}`, event_id: `$${'界'.repeat(1000)}` });
  assert.deepEqual(answer, { status: 200, body: { rejected: [] } });
  assert.deepEqual(sent, []);
});

test('without Apple’s key Android gets its pushes as ever, and an iPhone’s wait', async () => {
  const { notify, sent, google, logs } = setup(undefined, { FCM_SERVICE_ACCOUNT_JSON });
  assert.deepEqual(await notify({ ...event, devices: [android] }), { status: 200, body: { rejected: [] } });
  assert.equal(google.length, 2);
  assert.deepEqual(await notify(), { status: 502, body: {} });
  assert.deepEqual(sent, []);
  assert.deepEqual(logs, [{ event: 'apns_refused', status: 0, reason: 'NoUsableKey' }]);
  // Neither keeps the other from its own.
  assert.equal((await notify({ ...event, devices: [phone, android] })).status, 502);
  assert.equal(google.length, 3);
  const { notify: apple, google: none } = setup(undefined, { APNS_KEY_JSON });
  assert.equal((await apple()).status, 200);
  assert.deepEqual(none, []);
});

test('stays within the free plan’s 50 requests for a full list of failing phones', async () => {
  const { notify, sent, google } = setup(() => refusal(503, 'ServiceUnavailable'));
  const devices = Array.from({ length: 23 }, (_, n) => ({ ...phone, pushkey: token(n) }));
  assert.equal((await notify({ ...event, devices: [...devices, android] })).status, 502);
  assert(sent.length + google.length <= 50);
});
