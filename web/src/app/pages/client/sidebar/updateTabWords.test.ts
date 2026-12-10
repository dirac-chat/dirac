import assert from 'node:assert/strict';
import { test } from 'node:test';
import { updateTabWords } from './updateTabWords';

test('the update tile names the version and says what a click does', () => {
  assert.deepEqual(updateTabWords('available', '2.0.0-alpha.3', false), {
    title: 'Update Ready',
    detail: 'Dirac 2.0.0-alpha.3 · Click to reload',
  });
  assert.equal(
    updateTabWords('available', null, false).detail,
    'A new version of Dirac · Click to reload'
  );
  assert.equal(updateTabWords('urgent', '2.0.0-alpha.3', false).title, 'Reload to Update');
  assert.match(updateTabWords('urgent', null, true).detail, /failed to load/);
  assert.match(updateTabWords('reloading', '2.0.0-alpha.3', false).detail, /alpha\.3/);
  assert.match(updateTabWords('waiting', null, false).detail, /being sent/);
});
