import assert from 'node:assert/strict';
import test from 'node:test';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { accountInstead, accountOfSignIn } from './accountPlace';

const summary = (account: string, more: Partial<AccountSummary> = {}): AccountSummary =>
  ({ account, slot: account, phase: 'ready', signIn: `${account}-1`, ...more } as AccountSummary);

test('a sign-in belongs to its account until another one takes its place', () => {
  const me = summary('@me:example.org', { signIn: 'new', replacedSignIns: ['old'] });
  const find = (signIn?: string) => accountOfSignIn([me], { account: me.account, signIn });
  assert.equal(find('new'), me);
  assert.equal(find('old'), me, 'taken up again');
  assert.equal(find(undefined), me, 'an entry of before sign-ins were noted');
  assert.equal(find('of someone before'), undefined);
  assert.equal(accountOfSignIn([me], { account: '@you:example.org', signIn: 'new' }), undefined);
});

test('an account that can be shown comes before one whose session ended', () => {
  const ended = summary('@a:example.org', { phase: 'failed', attention: 'loggedOut' });
  const fine = summary('@b:example.org');
  assert.equal(accountInstead([ended, fine]), fine);
  assert.equal(accountInstead([ended]), ended);
  assert.equal(accountInstead([]), undefined);
});
