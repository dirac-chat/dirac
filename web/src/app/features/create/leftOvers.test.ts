import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStore } from 'jotai';
import { boundAtomsOwnerAtom } from '../../state/hooks/useBindAtoms';
import type { LeftOver } from './create';
import { leftOversAtom, setLeftOverAtom } from './leftOvers';

const left = (roomId: string, why = 'no'): LeftOver => ({
  roomId,
  name: roomId,
  problems: { calls: why },
});

test('what is left of a room is seen by the sign-in that made it alone', () => {
  const store = createStore();
  store.set(boundAtomsOwnerAtom, 'mika');
  store.set(setLeftOverAtom, 'other', '!a', left('!a'));
  assert.deepEqual(store.get(leftOversAtom), []);
  store.set(boundAtomsOwnerAtom, 'other');
  assert.deepEqual(store.get(leftOversAtom), [left('!a')]);
});

test('a new answer takes the place of the last one, and nothing left takes it off', () => {
  const store = createStore();
  store.set(boundAtomsOwnerAtom, 'mika');
  store.set(setLeftOverAtom, 'mika', '!a', left('!a'));
  store.set(setLeftOverAtom, 'mika', '!b', left('!b'));
  store.set(setLeftOverAtom, 'mika', '!a', left('!a', 'still no'));
  assert.deepEqual(store.get(leftOversAtom), [left('!a', 'still no'), left('!b')]);
  store.set(setLeftOverAtom, 'mika', '!a', undefined);
  assert.deepEqual(store.get(leftOversAtom), [left('!b')]);
});
