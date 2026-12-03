// node --test web/tests/support/scrub.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { scrubber } from './scrub.mjs';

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
