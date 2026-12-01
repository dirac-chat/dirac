import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { UiaAsk } from '../../../backend/protocol.gen';
import { chooseStage } from './stage';

const NATIVE = new Set(['m.login.password', 'm.login.dummy']);
const ask = (flows: string[][], extra: Partial<UiaAsk> = {}): UiaAsk => ({
  flows,
  completed: [],
  params: {},
  fallback: {},
  ...extra,
});

test('a flow the app can do itself comes first', () => {
  const chosen = chooseStage(
    ask([['m.login.sso'], ['m.login.password']], {
      fallback: { 'm.login.sso': 'https://hs.example/sso' },
    }),
    NATIVE
  );
  assert.deepEqual(chosen, { stage: 'm.login.password' });
});

test('single sign-on goes through the homeserver page', () => {
  const chosen = chooseStage(
    ask([['m.login.sso']], {
      fallback: { 'm.login.sso': 'https://hs.example/sso' },
    }),
    NATIVE
  );
  assert.deepEqual(chosen, { stage: 'm.login.sso', fallback: 'https://hs.example/sso' });
});

test('without a page for a stage the app lacks, nothing can be done', () => {
  assert.equal(chooseStage(ask([['m.login.sso']]), NATIVE), undefined);
});

test('the flow under way goes on after its completed stages', () => {
  const chosen = chooseStage(
    ask([['m.login.password', 'm.login.dummy'], ['m.login.sso']], {
      completed: ['m.login.password'],
    }),
    NATIVE
  );
  assert.deepEqual(chosen, { stage: 'm.login.dummy' });
});

test('flows the completed stages are not part of are left out', () => {
  const chosen = chooseStage(
    ask(
      [
        ['m.login.sso', 'm.login.password'],
        ['m.login.recaptcha', 'm.login.dummy'],
      ],
      {
        completed: ['m.login.sso'],
      }
    ),
    NATIVE
  );
  assert.deepEqual(chosen, { stage: 'm.login.password' });
});
