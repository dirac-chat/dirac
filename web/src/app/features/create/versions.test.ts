import assert from 'node:assert/strict';
import { test } from 'node:test';
import { usualVersion, versionOptions } from './versions';

test('versions go from new to old, by number, with the unstable ones marked at the end', () => {
  const options = versionOptions({
    default: '10',
    available: { 9: 'stable', 10: 'stable', 11: 'stable', 'org.example.next': 'unstable' },
  });
  assert.deepEqual(
    options.map(({ label }) => label),
    ['11', '10 (usual)', '9', 'org.example.next (unstable)']
  );
  assert.equal(options[1].value, '10');
});

test('the usual one is there also where the homeserver forgot it in its list', () => {
  const options = versionOptions({ default: '12', available: { 11: 'stable' } });
  assert.deepEqual(
    options.map(({ label }) => label),
    ['12 (usual)', '11']
  );
});

test('until the homeserver has said it, a room is taken for one of today', () => {
  assert.equal(usualVersion(undefined), '11');
  assert.equal(usualVersion({ default: '12', available: {} }), '12');
});
