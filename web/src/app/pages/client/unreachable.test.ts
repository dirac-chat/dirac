import assert from 'node:assert/strict';
import test from 'node:test';
import { unreachableText } from './unreachable';

test('a refused certificate may be the sign-in page of the Wi-Fi', () => {
  assert.equal(
    unreachableText({
      code: 'certificate',
      message: "this device does not trust the homeserver's certificate",
    }),
    "Can't connect: this device does not trust the homeserver's certificate. If this Wi-Fi network requires sign-in, sign in first. Dirac will reconnect automatically."
  );
});

test('a homeserver without https is only named', () => {
  assert.equal(
    unreachableText({ code: 'insecure', message: 'This server does not use a secure connection.' }),
    "Can't connect: this server does not use a secure connection."
  );
});
