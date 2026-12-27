import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Asked, Devices } from './engine';
import { OwnControl, devicesAfter } from './OwnControl';

const ON: Devices = {
  microphone: true,
  camera: false,
  sound: true,
  held: false,
  chosen: { microphone: true, camera: false, sound: true },
  refused: {},
};

const control = (before = {}, begins = { microphone: true, video: false, sound: true }) => {
  const asked: Asked[] = [];
  const one = new OwnControl(
    begins,
    before,
    (what) => asked.push(what),
    async () => undefined
  );
  return { one, asked };
};

test('who speaks hears, and who hears nobody is not heard', () => {
  const deaf = devicesAfter(ON, 'sound', false);
  assert.deepEqual([deaf.microphone, deaf.sound], [false, false]);
  const heard = devicesAfter(deaf, 'microphone', true);
  assert.deepEqual([heard.microphone, heard.sound], [true, true]);
  const again = devicesAfter(deaf, 'sound', true);
  assert.deepEqual([again.microphone, again.sound], [false, true]);
});

test('a hold turns all off, and what is chosen meanwhile comes after it', () => {
  const held = devicesAfter(devicesAfter(ON, 'hold', true), 'camera', true);
  assert.deepEqual([held.microphone, held.camera, held.sound], [false, false, false]);
  const after = devicesAfter(held, 'hold', false);
  assert.deepEqual([after.microphone, after.camera, after.sound], [true, true, true]);
});

test('while the call runs the native part is asked, and what it says shows', async () => {
  const { one, asked } = control();
  one.started();
  await one.toggleMicrophone();
  assert.deepEqual(asked, [{ what: 'microphone', on: false }]);
  assert.equal(one.getSnapshot().microphone, true, 'not before it is so');
  one.heard({ ...ON, microphone: false, chosen: { ...ON.chosen, microphone: false } });
  assert.equal(one.getSnapshot().microphone, false);
});

test('a call that failed still takes the choice for its next try', async () => {
  const { one, asked } = control();
  one.started();
  one.stopped();
  await one.toggleVideo();
  one.hold();
  assert.deepEqual(asked, []);
  assert.deepEqual(one.mediaChoices(), { microphone: true, video: true, sound: true });
  const { held, silent, heard, seen, microphone } = one.getSnapshot();
  assert.deepEqual([held, silent, heard, seen, microphone], [true, true, true, true, false]);
});

test('a refusal is told until it is read, and again when it is asked for again', async () => {
  const { one } = control();
  one.started();
  const refused = (): Devices => ({ ...ON, refused: { camera: 'blocked' } });
  await one.toggleVideo();
  one.heard(refused());
  assert.deepEqual(one.getSnapshot().refused, { video: 'blocked' });
  one.dismissRefusedDevices();
  assert.deepEqual(one.getSnapshot().refused, {});
  assert.deepEqual(one.refusals(), { video: 'blocked' });
  assert.deepEqual(one.dismissedDevices(), ['video']);
  assert.equal(one.mediaChoices().video, true, 'the next try asks again');
  await one.toggleVideo();
  assert.deepEqual(one.getSnapshot().refused, { video: 'blocked' });
});

test('what the try before was refused is told until the user asks for it', async () => {
  const { one, asked } = control({ refused: { video: 'blocked' } });
  assert.deepEqual(one.getSnapshot().refused, { video: 'blocked' });
  one.started();
  await one.toggleVideo();
  assert.deepEqual(one.getSnapshot().refused, {});
  assert.deepEqual(asked, [{ what: 'camera', on: true }]);
});

test('listeners hear of a change once, and of none not at all', () => {
  const { one } = control();
  let heard = 0;
  one.subscribe(() => {
    heard += 1;
  });
  one.started();
  one.heard({ ...ON });
  assert.equal(heard, 0);
  one.heard({ ...ON, held: true, microphone: false, sound: false });
  assert.equal(heard, 1);
});
