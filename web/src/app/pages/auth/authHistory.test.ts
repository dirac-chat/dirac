import test from 'node:test';
import assert from 'node:assert/strict';
import { ssoReturnDistance } from './authHistory';

test('single sign-on goes back to the first page of the sign-in run', () => {
  // The tab left from the third sign-in page of a run, at the fifth entry,
  // and came back after two pages of the homeserver: the run's first page
  // is five entries back from the page it came back to.
  assert.equal(ssoReturnDistance({ length: 5, depth: 3 }, 8), 5);
  // A run of one page, and one page of the homeserver.
  assert.equal(ssoReturnDistance({ length: 2, depth: 1 }, 4), 2);
});

test('a tab that came back by Back, or noted nothing, stays where it is', () => {
  assert.equal(ssoReturnDistance({ length: 5, depth: 3 }, 5), 0);
  assert.equal(ssoReturnDistance(undefined, 8), 0);
  assert.equal(ssoReturnDistance({ length: 'x', depth: 3 }, 8), 0);
  assert.equal(ssoReturnDistance({ length: 5, depth: 0 }, 8), 0);
});
