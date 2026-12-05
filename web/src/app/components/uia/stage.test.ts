import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { UiaAsk } from '../../../backend/protocol.gen';
import { chooseStage, flowsForStages } from './stage';
import { REGISTER_STAGES } from './useUia';

const NATIVE = new Set(['m.login.password', 'm.login.dummy']);
const REGISTER = new Set([
  'm.login.registration_token',
  'm.login.terms',
  'm.login.recaptcha',
  'm.login.email.identity',
  'm.login.dummy',
]);
const ask = (flows: string[][], extra: Partial<UiaAsk> = {}): UiaAsk => ({
  flows,
  completed: [],
  params: {},
  fallback: {},
  ...extra,
});

test('registration CAPTCHAs use the homeserver verification page', () => {
  const stage = 'm.login.recaptcha';
  const page = 'https://hs.example/captcha';
  assert.deepEqual(chooseStage(ask([[stage]], { fallback: { [stage]: page } }), REGISTER_STAGES), {
    stage,
    fallback: page,
    step: 1,
    steps: 1,
  });
});

test('a flow the app can do itself comes first', () => {
  const chosen = chooseStage(
    ask([['m.login.sso'], ['m.login.password']], {
      fallback: { 'm.login.sso': 'https://hs.example/sso' },
    }),
    NATIVE
  );
  assert.deepEqual(chosen, { stage: 'm.login.password', step: 1, steps: 1 });
});

test('single sign-on goes through the homeserver page', () => {
  const chosen = chooseStage(
    ask([['m.login.sso']], {
      fallback: { 'm.login.sso': 'https://hs.example/sso' },
    }),
    NATIVE
  );
  assert.deepEqual(chosen, {
    stage: 'm.login.sso',
    fallback: 'https://hs.example/sso',
    step: 1,
    steps: 1,
  });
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
  assert.deepEqual(chosen, { stage: 'm.login.dummy', step: 2, steps: 2 });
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
  assert.deepEqual(chosen, { stage: 'm.login.password', step: 2, steps: 2 });
});

test('the flow of the stages picked on a form comes first', () => {
  const flows = [
    ['m.login.recaptcha', 'm.login.terms'],
    ['m.login.recaptcha', 'm.login.terms', 'm.login.email.identity'],
  ];
  const chosen = chooseStage(ask(flows), REGISTER, [
    'm.login.email.identity',
    'm.login.terms',
    'm.login.recaptcha',
  ]);
  assert.deepEqual(chosen, { stage: 'm.login.recaptcha', step: 1, steps: 3 });
  const second = chooseStage(
    ask(flows, { completed: ['m.login.recaptcha', 'm.login.terms'] }),
    REGISTER,
    ['m.login.email.identity', 'm.login.terms', 'm.login.recaptcha']
  );
  assert.deepEqual(second, { stage: 'm.login.email.identity', step: 3, steps: 3 });
});

test('picked stages match a flow with a dummy stage besides', () => {
  assert.deepEqual(
    flowsForStages(
      [['m.login.registration_token', 'm.login.dummy'], ['m.login.email.identity']],
      ['m.login.registration_token']
    ),
    [['m.login.registration_token', 'm.login.dummy']]
  );
});

test('a stage nobody picked is still done when every flow has it', () => {
  const chosen = chooseStage(ask([['m.login.terms', 'm.login.recaptcha']]), REGISTER, [
    'm.login.recaptcha',
  ]);
  assert.deepEqual(chosen, { stage: 'm.login.terms', step: 1, steps: 2 });
});
