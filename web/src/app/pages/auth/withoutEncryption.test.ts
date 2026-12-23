import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  asksAboutEncryption,
  goOnWithoutEncryption,
  isWithoutEncryption,
} from './withoutEncryption';

const tab = (t: TestContext) => {
  const stored = new Map<string, string>();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      sessionStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
      },
    },
  });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
};

test('http is without encryption, except to this device itself', () => {
  [
    'http://example.org',
    'http://192.0.2.7:8008/',
    'http://localhost.example',
    'http://127.example',
  ].forEach((url) => assert.equal(isWithoutEncryption(url), true, url));
  [
    'https://example.org',
    'http://localhost:8008',
    'http://127.0.0.1/',
    'http://[::1]:8008/',
  ].forEach((url) => assert.equal(isWithoutEncryption(url), false, url));
});

test('it is asked once, and not for the homeserver of an account that is here', (t) => {
  tab(t);
  const plain = 'http://matrix.plain.example/';
  assert.equal(asksAboutEncryption('https://matrix.example.org/', []), false);
  assert.equal(asksAboutEncryption(plain, []), true);
  assert.equal(asksAboutEncryption(plain, [{ homeserver: 'https://matrix.plain.example' }]), true);
  assert.equal(asksAboutEncryption(plain, [{ homeserver: 'http://matrix.plain.example' }]), false);
  goOnWithoutEncryption(plain);
  assert.equal(asksAboutEncryption(plain, []), false);
  assert.equal(asksAboutEncryption('http://matrix.other.example/', []), true);
});
