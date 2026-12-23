import assert from 'node:assert/strict';
import test from 'node:test';
import { besideOf, withBeside } from './besideAddress';

test('mentions and pins stand in the address over a search, and give it back', () => {
  const search = new URLSearchParams('search=1&mode=unencrypted&term=lantern&at=%24row');
  const over = withBeside(search, 'mentions');
  assert.equal(besideOf(over), 'mentions');
  assert.equal(over.get('term'), 'lantern');
  // One takes the other's place.
  assert.equal(besideOf(withBeside(over, 'pins')), 'pins');
  assert.equal(withBeside(over).toString(), search.toString());
});

test('an address that names neither has nothing of the kind', () => {
  assert.equal(besideOf(new URLSearchParams('beside=members')), undefined);
  assert.equal(besideOf(new URLSearchParams('search=1')), undefined);
});
