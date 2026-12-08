import assert from 'node:assert/strict';
import test from 'node:test';
import { markSignIn, signInAsked, signInPrompt, signInToAsk } from './signInVerificationState';

const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  },
});

test('a sign-in is asked until it was asked, and only that sign-in', () => {
  store.clear();
  markSignIn('@ana:example.org', 'NEWDEVICE');
  assert.equal(signInToAsk('@ana:example.org', 'NEWDEVICE'), true);
  // A session of the same account made by an earlier sign-in is not.
  assert.equal(signInToAsk('@ana:example.org', 'OLDDEVICE'), false);
  assert.equal(signInToAsk('@ben:example.org', 'NEWDEVICE'), false);
  signInAsked('@ana:example.org');
  assert.equal(signInToAsk('@ana:example.org', 'NEWDEVICE'), false);
  assert.equal(store.size, 0);
});

test('each account added is asked on its own', () => {
  store.clear();
  markSignIn('@ana:example.org', 'ANADEVICE');
  markSignIn('@ben:example.org', 'BENDEVICE');
  signInAsked('@ana:example.org');
  assert.equal(signInToAsk('@ana:example.org', 'ANADEVICE'), false);
  assert.equal(signInToAsk('@ben:example.org', 'BENDEVICE'), true);
});

test('a sign-in without a session of its own is never asked', () => {
  store.clear();
  markSignIn('@ana:example.org', undefined);
  markSignIn('@ana:example.org', '');
  assert.equal(signInToAsk('@ana:example.org', ''), false);
  assert.equal(store.size, 0);
});

test('storage that cannot be read or written asks nothing and throws nothing', () => {
  store.clear();
  store.set('dirac-verify-sign-ins', '{not json');
  assert.equal(signInToAsk('@ana:example.org', 'NEWDEVICE'), false);
  store.set('dirac-verify-sign-ins', JSON.stringify({ '@ana:example.org': 5 }));
  assert.equal(signInToAsk('@ana:example.org', '5'), false);
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new Error('blocked');
    },
  });
  try {
    assert.doesNotThrow(() => markSignIn('@ana:example.org', 'NEWDEVICE'));
    assert.equal(signInToAsk('@ana:example.org', 'NEWDEVICE'), false);
    assert.doesNotThrow(() => signInAsked('@ana:example.org'));
  } finally {
    if (saved) Object.defineProperty(globalThis, 'localStorage', saved);
  }
});

test('nothing is decided before the state is known', () => {
  assert.equal(signInPrompt(undefined, undefined, false), undefined);
  // Recovery still being read.
  assert.equal(signInPrompt({ verified: false }, undefined, true), undefined);
  assert.equal(signInPrompt({ verified: true, verificationError: true }, undefined, true), undefined);
});

test('a verified device is never asked', () => {
  assert.equal(signInPrompt({ verified: true }, undefined, false), 'none');
  assert.equal(signInPrompt({ verified: true }, 'setup', false), 'none');
});

test('a device the recovery key can verify is asked at once', () => {
  assert.equal(signInPrompt({ verified: false }, 'verify', false), 'verify');
});

test('an unverified device without recovery is asked only once that held', () => {
  // A new account gets its identity moments after its first sign-in.
  assert.equal(signInPrompt({ verified: false }, 'unverified', false), undefined);
  assert.equal(signInPrompt({ verified: false }, 'unverified', true), 'unverified');
});

test('a damaged identity is offered its reset', () => {
  assert.equal(signInPrompt({ verified: false }, 'damaged', false), 'damaged');
});
