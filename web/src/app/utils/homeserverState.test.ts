import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../backend/client';
import { homeserverStateReader, readToChange } from './homeserverState';

const answering = (answer: () => unknown) =>
  homeserverStateReader(async () => answer())('!hall', 'm.room.join_rules', '');

const refusal = (errcode: string, status: number) => () => {
  throw new BackendError({ code: 'matrix', message: errcode, matrix: { errcode, status } });
};

test('an event the homeserver has is read whole, and an empty one stays empty', async () => {
  assert.deepEqual(await answering(() => ({ join_rule: 'invite' })), { join_rule: 'invite' });
  assert.deepEqual(await answering(() => ({})), {});
});

test('only a 404 with M_NOT_FOUND means there is no such event', async () => {
  assert.equal(await answering(refusal('M_NOT_FOUND', 404)), undefined);
  await assert.rejects(answering(refusal('M_NOT_FOUND', 403)), /M_NOT_FOUND/);
  await assert.rejects(answering(refusal('M_FORBIDDEN', 404)), /M_FORBIDDEN/);
});

test('an answer that is not an event content is a failed read', async () => {
  await assert.rejects(
    answering(() => null),
    /no state content/
  );
  await assert.rejects(
    answering(() => 'busy'),
    /no state content/
  );
  await assert.rejects(
    answering(() => [{ join_rule: 'invite' }]),
    /no state content/
  );
  await assert.rejects(
    answering(() => ({ errcode: 'M_UNKNOWN', error: 'try later' })),
    /answered M_UNKNOWN/
  );
});

test('a change starts from what was read, or from nothing there, never from a failed read', async () => {
  assert.deepEqual(await readToChange(answering(() => ({ ban: 60 }))), { ban: 60 });
  assert.equal(await readToChange(answering(refusal('M_NOT_FOUND', 404))), undefined);
  await assert.rejects(
    readToChange(answering(refusal('M_FORBIDDEN', 403))),
    /^Error: Couldn’t read the current settings\. Nothing changed\. .*M_FORBIDDEN/
  );
  await assert.rejects(
    readToChange(answering(() => null)),
    /^Error: Couldn’t read the current settings\. Nothing changed\./
  );
});
