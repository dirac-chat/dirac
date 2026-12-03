import test from 'node:test';
import assert from 'node:assert/strict';
import { ringToneSwitch } from './ringtone';

test('turning sounds off stops a ring tone that plays, and on starts it again', () => {
  const heard: string[] = [];
  const tone = ringToneSwitch(() => {
    heard.push('start');
    return () => heard.push('stop');
  });
  tone.set(true);
  tone.set(true);
  assert.deepEqual(heard, ['start'], 'one tone at a time');
  tone.set(false);
  assert.deepEqual(heard, ['start', 'stop'], 'stopped at once');
  tone.set(false);
  tone.set(true);
  assert.deepEqual(heard, ['start', 'stop', 'start']);
  tone.set(false);
  assert.deepEqual(heard, ['start', 'stop', 'start', 'stop']);
});
