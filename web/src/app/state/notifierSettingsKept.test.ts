import assert from 'node:assert/strict';
import { test } from 'node:test';
import { switchesNotKept } from './notifierSettingsKept';

test("the app's answer that the switches were not kept is recognized, and only it", () => {
  assert.equal(
    switchesNotKept('the notification switches could not be kept for the next start'),
    true
  );
  assert.equal(switchesNotKept(new Error('notifications have not started')), false);
  assert.equal(switchesNotKept(undefined), false);
});
