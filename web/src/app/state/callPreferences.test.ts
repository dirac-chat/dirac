import test from 'node:test';
import assert from 'node:assert/strict';
import { CallPreferences, turned } from './callPreferences';

const set = (microphone: boolean, sound: boolean, video = false): CallPreferences => ({
  microphone,
  video,
  sound,
});

test('who will hear nobody will not be heard either', () => {
  assert.deepEqual(turned(set(true, true), 'sound'), set(false, false));
  assert.deepEqual(turned(set(false, true), 'sound'), set(false, false));
  // The sound comes back alone, and with the microphone.
  assert.deepEqual(turned(set(false, false), 'sound'), set(false, true));
  assert.deepEqual(turned(set(false, false), 'microphone'), set(true, true));
});

test('the microphone goes off alone, and the camera is on its own', () => {
  assert.deepEqual(turned(set(true, true), 'microphone'), set(false, true));
  assert.deepEqual(turned(set(true, true), 'video'), set(true, true, true));
  assert.deepEqual(turned(set(false, false, true), 'video'), set(false, false));
});
