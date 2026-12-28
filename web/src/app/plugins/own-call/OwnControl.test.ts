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
    { what: 'microphone', on: true, mutes: 0 },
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
  assert.deepEqual(await unmutedAndThen(() => undefined), [
    { what: 'microphone', on: true, mutes: 0 },
  ]);
});

const MUTED: Devices = {
  ...ON,
  microphone: false,
  chosen: { ...ON.chosen, microphone: false },
};

test('an unmute says which mutes outside the page it knew, and is dropped for a later one', async () => {
  const { one, asked } = control();
  one.started();
  one.heard({ ...MUTED, mutes: 1 });
  await one.toggleMicrophone();
  assert.deepEqual(asked, [{ what: 'microphone', on: true, mutes: 1 }]);
  assert.deepEqual(await unmutedAndThen((other) => other.heard({ ...MUTED, mutes: 1 })), []);
});

test('an unmute before the first word of the native part knows of no mute', async () => {
  const { one, asked } = control({}, { microphone: false, video: false, sound: true });
  one.started();
  await one.toggleMicrophone();
  assert.deepEqual(asked, [{ what: 'microphone', on: true, mutes: 0 }]);
});

test('a mute or an unmute outside the page ends the refusal of the try before', () => {
  const heardOf = (state: Devices & { mutes?: number }) => {
    const { one } = control(
      { refused: { audio: 'blocked' } },
      { microphone: false, video: false, sound: true }
    );
    one.started();
    one.heard(state);
    return [one.mediaChoices().microphone, one.refusals()];
  };
  assert.deepEqual(heardOf({ ...MUTED, mutes: 0 }), [true, { audio: 'blocked' }]);
  assert.deepEqual(heardOf({ ...MUTED, mutes: 1 }), [false, {}]);
  assert.deepEqual(heardOf(ON), [true, {}]);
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

test('a mute counts for the next try though this one ended before it was heard of', async () => {
  const running = () => {
    const { one } = control();
    one.started();
    one.heard({ ...ON, mutes: 0 });
    return one;
  };
  const muted = running();
  await muted.toggleMicrophone();
  assert.equal(muted.mediaChoices().microphone, false, 'cut off');
  muted.heard({ ...ON, mutes: 0 });
  assert.equal(muted.mediaChoices().microphone, false, 'a word from before the mute');
  muted.stopped();
  assert.equal(muted.mediaChoices().microphone, false, 'given up');
  assert.equal(muted.getSnapshot().heard, false);
  const refused = running();
  await refused.toggleMicrophone();
  refused.heard({ ...MUTED, refused: { microphone: 'unavailable' } });
  assert.equal(refused.mediaChoices().microphone, false, 'refused before the mute came');
  const deaf = running();
  deaf.toggleSound();
  deaf.stopped();
  assert.equal(deaf.mediaChoices().microphone, false);
  const outside = running();
  outside.stopped();
  outside.heardLate({ mutes: 0 });
  assert.equal(outside.mediaChoices().microphone, true);
  outside.heardLate({ mutes: 1 });
  assert.equal(outside.mediaChoices().microphone, false);
  const again = running();
  await again.toggleMicrophone();
  again.heard(MUTED);
  await again.toggleMicrophone();
  again.heard(ON);
  assert.equal(again.mediaChoices().microphone, true);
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
