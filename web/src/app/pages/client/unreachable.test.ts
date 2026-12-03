import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unreachableText } from './unreachable';

test('the banner says why the homeserver cannot be reached, as one sentence', () => {
  assert.equal(
    unreachableText("this device does not trust the homeserver's certificate"),
    "Can't connect: this device does not trust the homeserver's certificate."
  );
  assert.equal(
    unreachableText('This server does not use a secure connection.'),
    "Can't connect: this server does not use a secure connection."
  );
});
