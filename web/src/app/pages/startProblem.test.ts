import test from 'node:test';
import assert from 'node:assert/strict';
import { startActions, startProblem } from './startProblem';

test('a lost key offers trying again first, and moving the data only once confirmed', () => {
  const problem = startProblem(
    'storeKeyLost',
    "the Secret Service (KeePassXC) answered and holds no key for Dirac. Dirac's data folder is /data/backend"
  );
  const actions = startActions(problem);
  assert.equal(actions[0].label, 'Try Again');
  assert.equal(actions[0].primary, true);
  assert.equal(actions[0].action, 'reload');
  const setAside = actions.find((action) => action.action === 'setAside');
  assert.ok(setAside, 'signing in again is offered');
  assert.equal(setAside.primary, false);
  assert.equal(setAside.label, 'Sign In Again');
  assert.match(setAside.confirm ?? '', /deletes nothing/);
  assert.match(setAside.confirm ?? '', /unreadable/);
  assert.match(problem.detail ?? '', /KeePassXC/);
});

test('problems with nothing to set aside offer only trying again', () => {
  ['secretStoreUnreachable', 'storeNotConverted', 'pageStorage'].forEach((reason) => {
    const actions = startActions(startProblem(reason, 'why'));
    assert.deepEqual(
      actions.map((action) => [action.action, action.primary]),
      [['reload', true]],
      reason
    );
  });
  assert.deepEqual(startActions(startProblem('failed', 'why'))[0].action, 'retry');
});
