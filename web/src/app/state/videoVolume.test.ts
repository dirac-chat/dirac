import test from 'node:test';
import assert from 'node:assert/strict';

// `videoVolume.ts` builds its atom at import time, which reads `localStorage`.
// Node has none, so it is stubbed before the module is pulled in; only the pure
// helpers are under test here.
const store = new Map<string, string>();
const globals = globalThis as unknown as Record<string, unknown>;
globals.localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => {
    store.set(key, value);
  },
};

const loadModule = () => import('./videoVolume');

test('clamps and replaces stored volumes that a media element would reject', async () => {
  const { DEFAULT_VIDEO_VOLUME, sanitizeVideoVolume } = await loadModule();
  assert.deepEqual(sanitizeVideoVolume({ volume: 0.4, muted: true }), { volume: 0.4, muted: true });
  assert.deepEqual(sanitizeVideoVolume({ volume: 5, muted: false }), { volume: 1, muted: false });
  assert.deepEqual(sanitizeVideoVolume({ volume: -1, muted: false }), { volume: 0, muted: false });
  assert.deepEqual(sanitizeVideoVolume({ volume: NaN, muted: true }), { volume: 1, muted: true });
  assert.deepEqual(sanitizeVideoVolume({ volume: '0.5' }), DEFAULT_VIDEO_VOLUME);
  assert.deepEqual(sanitizeVideoVolume(undefined), DEFAULT_VIDEO_VOLUME);
  assert.deepEqual(sanitizeVideoVolume('nonsense'), DEFAULT_VIDEO_VOLUME);
});

test('remembers what the user did to the controls', async () => {
  const { nextVideoVolume } = await loadModule();
  const current = { volume: 1, muted: false };
  assert.deepEqual(nextVideoVolume(current, { volume: 0.3, muted: false }, false), {
    volume: 0.3,
    muted: false,
  });
  assert.deepEqual(nextVideoVolume(current, { volume: 1, muted: true }, false), {
    volume: 1,
    muted: true,
  });
});

test('keeps the current value identical when nothing moved, so no write happens', async () => {
  const { nextVideoVolume } = await loadModule();
  const current = { volume: 0.3, muted: true };
  assert.equal(nextVideoVolume(current, { volume: 0.3, muted: true }, false), current);
});

test('never lets the autoplay mute overwrite a remembered unmuted state', async () => {
  const { nextVideoVolume } = await loadModule();
  const current = { volume: 0.3, muted: false };
  // Muted only because the timeline started the video without a user gesture.
  assert.equal(nextVideoVolume(current, { volume: 0.3, muted: true }, true), current);
  // Unmuting one of those videos is a real choice and is remembered, as is the
  // volume the user drags it to while it is still autoplay-muted.
  assert.deepEqual(nextVideoVolume(current, { volume: 0.3, muted: false }, true), current);
  assert.deepEqual(nextVideoVolume(current, { volume: 0.8, muted: true }, true), {
    volume: 0.8,
    muted: false,
  });
});

test('remembers a mute the user applies to a video they already unmuted', async () => {
  const { nextVideoVolume } = await loadModule();
  // Once unmuted the element is no longer autoplay-muted, so this mute counts.
  const current = { volume: 0.3, muted: false };
  assert.deepEqual(nextVideoVolume(current, { volume: 0.3, muted: true }, false), {
    volume: 0.3,
    muted: true,
  });
});
