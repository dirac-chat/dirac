import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { UiaAsk } from '../../../backend/protocol.gen';
import { answerForUser, questionKey } from './useUia';

const ask = (extra: Partial<UiaAsk> = {}): UiaAsk => ({
  flows: [['m.login.registration_token', 'm.login.dummy']],
  completed: [],
  params: {},
  fallback: {},
  session: 'session-one',
  ...extra,
});
const token = { stage: 'm.login.registration_token', token: 'from the form' } as const;

test('an answer the form gave goes once per question', () => {
  const answered = new Set<string>();
  assert.deepEqual(answerForUser(ask(), token.stage, token, answered), token);
  // The same question again: the homeserver did not take it, the user decides.
  assert.equal(answerForUser(ask(), token.stage, token, answered), undefined);
  assert.equal(answerForUser(ask(), token.stage, token, answered), undefined);
});

test('a question with a complaint goes to the user', () => {
  const answered = new Set<string>();
  const refused = ask({ error: { errcode: 'M_FORBIDDEN', message: 'no' } });
  assert.equal(answerForUser(refused, token.stage, token, answered), undefined);
});

test('the next stage of the flow is a new question', () => {
  const answered = new Set<string>();
  const dummy = { stage: 'm.login.dummy' } as const;
  assert.deepEqual(answerForUser(ask(), token.stage, token, answered), token);
  const next = ask({ completed: ['m.login.registration_token'] });
  assert.deepEqual(answerForUser(next, dummy.stage, dummy, answered), dummy);
  assert.equal(answerForUser(next, dummy.stage, dummy, answered), undefined);
});

test('a new session is a new question', () => {
  const answered = new Set<string>();
  assert.deepEqual(answerForUser(ask(), token.stage, token, answered), token);
  assert.deepEqual(
    answerForUser(ask({ session: 'session-two' }), token.stage, token, answered),
    token
  );
});

test('the completed stages are compared in any order', () => {
  assert.equal(
    questionKey(ask({ completed: ['a', 'b'] }), 'c'),
    questionKey(ask({ completed: ['b', 'a'] }), 'c')
  );
});
