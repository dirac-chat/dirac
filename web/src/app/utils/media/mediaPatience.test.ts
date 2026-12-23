import assert from 'node:assert/strict';
import test from 'node:test';
import { abortWhenStill } from './mediaPatience';

test('a picture may take as long as something comes of it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const still = abortWhenStill(controller, 'https://example.org/a.png', 1000);
  for (let part = 0; part < 10; part += 1) {
    t.mock.timers.tick(900);
    still.moved();
  }
  assert.equal(controller.signal.aborted, false);
  t.mock.timers.tick(1000);
  assert.equal(controller.signal.aborted, true);
});

test('a picture that came whole is not given up', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  abortWhenStill(controller, 'https://example.org/a.png', 1000).end();
  t.mock.timers.tick(10_000);
  assert.equal(controller.signal.aborted, false);
});
