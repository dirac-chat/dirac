// node --test web/tests/support/scrub.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { report, scrubber } from './scrub.mjs';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJAYWxpY2U6aHMuZXhhbXBsZS5vcmcifQ.c2lnbmF0dXJlLWJ5dGVz';

test('failure output names no token, transport, homeserver, account or room', () => {
  const { scrub, learn } = scrubber('https://hs.example.org');
  learn('https://jwt.example.net/livekit/jwt');
  const text = scrub(
    [
      `token ${JWT}`,
      'POST https://jwt.example.net/livekit/jwt/get_token 401',
      'server_name jwt.example.net',
      '{"foci_preferred":[{"type":"livekit","livekit_service_url":"https://other-jwt.example.com"}]}',
      'later: other-jwt.example.com refused',
      'wss://sfu.example.com:7881/rtc?access_token=abc',
      'GET https://hs.example.org/_matrix/client/v3/sync for @alice:hs.example.org in !abcdefgh:hs.example.org',
      'page http://127.0.0.1:8096/#/home',
    ].join('\n')
  );
  [
    'eyJ',
    'jwt.example.net',
    'other-jwt.example.com',
    'sfu.example.com',
    'hs.example.org',
    'alice',
    'abcdefgh',
  ].forEach((secret) => assert.ok(!text.includes(secret), `${secret} in ${text}`));
  assert.ok(text.includes('http://127.0.0.1:8096/#/home'), 'the app stays');
});

test('a credential is hidden by its key, whatever its value looks like', () => {
  const { scrub } = scrubber('https://hs.example.org');
  const text = scrub(
    [
      'wss://sfu.example.com:7881/rtc?access_token=opaqueQUERY&auto_subscribe=1',
      '{"access_token":"opaqueJSON","token_type":"Bearer","expires_in":3600}',
      '"{\\"access_token\\":\\"opaqueESCAPED\\",\\"x\\":1}"',
      "{ access_token: 'opaqueINSPECTED', other: 1 }",
      '{"openid_token":{"access_token":"opaqueNESTED","matrix_server_name":"hs"}}',
      '{"jwt": 9876543210, "password": "opaquePASSWORD"}',
      'Authorization: Bearer opaqueBEARER',
      'body token=opaqueFORM&type=m.login.token',
    ].join('\n')
  );
  [
    'opaqueQUERY',
    'opaqueJSON',
    'opaqueESCAPED',
    'opaqueINSPECTED',
    'opaqueNESTED',
    '9876543210',
    'opaquePASSWORD',
    'opaqueBEARER',
    'opaqueFORM',
  ].forEach((secret) => assert.ok(!text.includes(secret), `${secret} in ${text}`));
  assert.ok(text.includes('"expires_in":3600'), 'what is not a credential stays');
});

test('every long run of URL-safe characters is hidden, whatever stands around it', () => {
  const { scrub } = scrubber('https://hs.example.org');
  const text = scrub(
    [
      // A bare value after words, with no key.
      'OpenID token BAREvalueWithNoKeyAtAll0123456789',
      // A percent-encoded key the keyed rule does not read.
      'GET /x?access%5Ftoken=PERCENTencodedKeyValue0123&y=1',
      'percent%2Dencoded%2DvalueSPLITbyEscapes',
      'kept 1234567890123456789 end',
    ].join('\n')
  );
  [
    'BAREvalueWithNoKeyAtAll0123456789',
    'PERCENTencodedKeyValue0123',
    'valueSPLITbyEscapes',
  ].forEach((secret) => assert.ok(!text.includes(secret), `${secret} in ${text}`));
  assert.ok(text.includes('kept 1234567890123456789 end'), 'a run of 19 stays');
});

test('an escaped quote inside a credential is part of it, however short its parts', () => {
  const { scrub } = scrubber('https://hs.example.org');
  // Each part shorter than the long-run rule takes: the keyed rule alone hides them.
  const text = scrub(
    [
      '{"access_token":"Qa\\"Zb","after":"kept"}',
      "{ password: 'Qc\\'Zd', after: 'kept' }",
      '"{\\"access_token\\":\\"Qe\\",\\"after\\":\\"kept\\"}"',
      '{"secret":"Qf\\\\","after":"kept"}',
      // JSON written as a string, whose credential has a quote inside.
      '"{\\"access_token\\":\\"Qg\\\\\\"Zh\\",\\"after\\":\\"kept\\"}"',
    ].join('\n')
  );
  ['Qa', 'Zb', 'Qc', 'Zd', 'Qe', 'Qf', 'Qg', 'Zh'].forEach((part) =>
    assert.ok(!text.includes(part), `${part} in ${text}`)
  );
  assert.equal(text.split('kept').length - 1, 5, `what follows each stays: ${text}`);
});

test("a report shows a suite's own labels and numbers as they are, and scrubs its text", () => {
  const { scrub } = scrubber('https://hs.example.org');
  const text = report(scrub, {
    callerHangsUpWhileRinging: 'gone for @alice:hs.example.org',
    statusOfTheTokenRequest: 401,
    twoDevicesInTheCallBar: { bar: 2, cards: 2, people: 1, shown: true },
    services: [3, 'https://hs.example.org/x'],
  });
  assert.equal(
    text,
    [
      'callerHangsUpWhileRinging: gone for <user>',
      'statusOfTheTokenRequest: 401',
      'twoDevicesInTheCallBar: { bar: 2, cards: 2, people: 1, shown: true }',
      'services: [3, https://<homeserver>/x]',
    ].join('\n')
  );
});
