import assert from 'node:assert/strict';
import test from 'node:test';
import { createNavigationGate } from './navigationGate';

test('a navigation goes ahead when nothing moved since it began', () => {
  const gate = createNavigationGate(() => '#/home/');
  const current = gate.begin();
  assert.equal(current(), true);
});

test('a newer navigation through the gate cancels an older pending one', () => {
  const gate = createNavigationGate(() => '#/home/');
  const first = gate.begin();
  const second = gate.begin();
  assert.equal(first(), false);
  assert.equal(second(), true);
});

test('leaving the page some other way cancels a pending navigation', () => {
  let location = '#/home/!dock';
  const gate = createNavigationGate(() => location);
  const pending = gate.begin();
  location = '#/inbox/';
  assert.equal(pending(), false);
});

test('a pending navigation is dropped when the client goes, even at the same address', () => {
  const gate = createNavigationGate(() => '#/home/');
  const pending = gate.begin();
  gate.cancel();
  assert.equal(pending(), false);
});
