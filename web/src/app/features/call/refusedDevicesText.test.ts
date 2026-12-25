import test from 'node:test';
import assert from 'node:assert/strict';
import { refusedDevicesText } from './refusedDevicesText';

test('each reason has its sentence, for the devices it is about', () => {
  assert.deepEqual(refusedDevicesText({}, false), []);
  assert.deepEqual(refusedDevicesText({ audio: 'blocked' }, false), [
    'Microphone blocked. Try turning it on again or allow access in your browser’s site settings.',
  ]);
  assert.deepEqual(refusedDevicesText({ audio: 'blocked', video: 'blocked' }, true), [
    'Microphone and camera blocked. Try each button again or allow access for Dirac in your system settings.',
  ]);
  assert.deepEqual(refusedDevicesText({ audio: 'unavailable', video: 'unavailable' }, true), [
    'Dirac can’t use the microphone or camera. Close any other apps using them and try again.',
  ]);
  assert.deepEqual(refusedDevicesText({ audio: 'unavailable', video: 'blocked' }, true), [
    'Camera blocked. Try turning it on again or allow access for Dirac in your system settings.',
    'Dirac can’t use the microphone. Close any other apps using it and try again.',
  ]);
});
