import test from 'node:test';
import assert from 'node:assert/strict';
import { privilegedCreators } from './useRoomDetails';

const creators = ['@founder:example.org', '@cofounder:example.org'];

test('creators hold power of their own from room version 12 on', () => {
  assert.deepEqual([...privilegedCreators({ version: '12', creators })], creators);
});

test('creators of an older room are ordinary users with their level', () => {
  ['1', '6', '10', '11'].forEach((version) => {
    assert.equal(privilegedCreators({ version, creators }).size, 0, version);
  });
});

test('a room whose version is not known yet has no privileged creators', () => {
  assert.equal(privilegedCreators({ creators }).size, 0);
  assert.equal(privilegedCreators(undefined).size, 0);
});
