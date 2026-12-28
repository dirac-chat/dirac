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

test('a mute from outside is sent also while an unmute is on its way', async () => {
  const { one, asked } = control();
  one.started();
  one.heard({ ...ON, microphone: false, chosen: { ...ON.chosen, microphone: false } });
  await one.toggleMicrophone();
  assert.equal(one.setMicrophone(false), false);
  assert.deepEqual(asked, [
    { what: 'microphone', on: true },
    { what: 'microphone', on: false },
  ]);
});

/** What is asked after `turnOff`, where the user unmuted before and the system's question is open. */
const unmutedAndThen = async (turnOff: (one: OwnControl) => void) => {
  let answer: (() => void) | undefined;
  const asked: Asked[] = [];
  const one = new OwnControl(
    { microphone: false, video: false, sound: true },
    {},
    (what) => asked.push(what),
    () =>
      new Promise<void>((resolve) => {
        answer = resolve;
      })
  );
  one.started();
  one.heard({ ...ON, microphone: false, chosen: { ...ON.chosen, microphone: false } });
  const unmuted = one.toggleMicrophone();
  turnOff(one);
  answer?.();
  await unmuted;
  return asked;
};

test('no microphone goes on that was turned off while the system asked the user', async () => {
  assert.deepEqual(await unmutedAndThen((one) => one.setMicrophone(false)), [
    { what: 'microphone', on: false },
  ]);
  assert.deepEqual(await unmutedAndThen((one) => one.toggleSound()), [
    { what: 'sound', on: false },
  ]);
  assert.deepEqual(await unmutedAndThen(() => undefined), [{ what: 'microphone', on: true }]);
});

test('a microphone that was refused stays off in the next try once the user turned it off', () => {
  const nextTry = (turnOff: (one: OwnControl) => void) => {
    const begins = { microphone: false, video: false, sound: true };
    const { one } = control({ refused: { audio: 'blocked' } }, begins);
    assert.equal(one.mediaChoices().microphone, true);
    turnOff(one);
    return one.mediaChoices();
  };
  const off = { microphone: false, video: false };
  assert.deepEqual(
    nextTry((one) => one.setMicrophone(false)),
    { ...off, sound: true }
  );
  assert.deepEqual(
    nextTry((one) => one.toggleSound()),
    { ...off, sound: false }
  );
  const refused = { ...ON, microphone: false, refused: { microphone: 'blocked' } } as const;
  assert.deepEqual(devicesAfter(refused, 'sound', false).refused, {});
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
