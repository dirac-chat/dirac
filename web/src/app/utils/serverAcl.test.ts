import assert from 'node:assert/strict';
import test from 'node:test';
import { ServerRules, ServerRulesChange, changeServerRules, letsIn } from './serverAcl';

const OWN = 'home.example';
const change = (rules: ServerRules | undefined, what: Partial<ServerRulesChange>, own = OWN) =>
  changeServerRules(rules, { allow: [], deny: [], removeAllow: [], removeDeny: [], ...what }, own);

test('a room without rules goes on letting every other server in', () => {
  assert.deepEqual(change(undefined, { deny: ['spam.example'] }), {
    allow: ['*'],
    deny: ['spam.example'],
  });
});

test('only what was asked for changes', () => {
  const rules = {
    allow: ['*'],
    allow_ip_literals: false,
    deny: ['old.example', 'spam.example'],
    'org.example.note': 'kept',
  };
  assert.deepEqual(change(rules, { deny: ['bad.example'], removeDeny: ['old.example'] }), {
    ...rules,
    deny: ['spam.example', 'bad.example'],
  });
  assert.deepEqual(change({ allow: ['*'] }, { allow: ['good.example'] }), {
    allow: ['*', 'good.example'],
  });
});

test('nothing to change is no change', () => {
  assert.throws(() => change(undefined, {}), /name a server/);
  assert.throws(() => change(undefined, { removeDeny: ['a.example'] }), /already say so/);
  assert.throws(
    () => change({ allow: ['*'], deny: ['a.example'] }, { deny: ['a.example'] }),
    /already say so/
  );
});

test('rules that let nobody in are refused, and not widened silently', () => {
  assert.throws(() => change({ allow: ['*'] }, { removeAllow: ['*'] }), /no server would be/);
  [{ allow: [] }, {}, { allow: 'all' }].forEach((rules) => {
    assert.throws(() => change(rules, { deny: ['spam.example'] }), /no server would be/);
    assert.deepEqual(change(rules, { allow: ['*'] }).allow, ['*']);
  });
});

test('rules that shut the own server out are refused', () => {
  [{ deny: ['*'] }, { deny: [OWN] }, { deny: ['*.EXAMPLE'] }, { deny: ['hom?.example'] }].forEach(
    (what) => assert.throws(() => change(undefined, what), /your own server, home\.example/)
  );
  assert.throws(
    () => change({ allow: ['*', 'far.example'] }, { removeAllow: ['*'] }),
    /your own server/
  );
  assert.throws(() => change(undefined, { deny: [OWN] }, `${OWN}:8448`), /your own server/);
});

test('entries are matched as the specification has it', () => {
  const allows = (entry: string, name: string) => letsIn({ allow: [entry] }, name);
  assert.equal(allows('*.example', 'a.b.example'), true);
  assert.equal(allows('*.example', 'example'), false);
  assert.equal(allows('a*b*c', 'aXbXbXc'), true);
  assert.equal(allows('a*b*c', 'aXbX'), false);
  assert.equal(allows('a.example', 'aXexample'), false);
  assert.equal(allows('?.example', 'ab.example'), false);
  assert.equal(letsIn({ allow: ['*'], allow_ip_literals: false }, '192.0.2.1:8448'), false);
  assert.equal(letsIn({ allow: ['*'], allow_ip_literals: false }, '[2001:db8::1]'), false);
  assert.equal(letsIn({ allow: ['*'] }, '192.0.2.1'), true);
});
