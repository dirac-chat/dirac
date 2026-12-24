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
  const asks = (baseUrl: string, homeserver?: string) =>
    asksAboutEncryption('plain.example', baseUrl, homeserver ? [{ homeserver }] : []);
  assert.equal(asks('https://matrix.example.org/'), undefined);
  assert.equal(asks(plain), 'connection');
  assert.equal(asks(plain, 'https://matrix.plain.example'), 'connection');
  assert.equal(asks(plain, 'http://matrix.plain.example'), undefined);
  goOnWithoutEncryption(plain);
  assert.equal(asks(plain), undefined);
  assert.equal(asks('http://matrix.other.example/'), 'connection');
});

test('it is asked as well where a homeserver was looked up without encryption', (t) => {
  tab(t);
  const found = 'https://matrix.example.org/';
  const asks = (server: string, homeserver?: string) =>
    asksAboutEncryption(server, found, homeserver ? [{ homeserver }] : []);
  ['example.org', 'example.org:8448', 'https://example.org', 'http', 'http.example'].forEach(
    (server) => assert.equal(asks(server), undefined, server)
  );
  ['http://localhost:8008', 'http://127.0.0.1', 'http://'].forEach((server) =>
    assert.equal(asks(server), undefined, server)
  );
  ['http://example.org', 'HTTP://example.org', 'http://192.0.2.7:8008'].forEach((server) =>
    assert.equal(asks(server), 'lookup', server)
  );
  assert.equal(asks('http://example.org', 'https://matrix.example.org'), undefined);
  // Once for the homeserver, however it is named; again if it leads to another.
  goOnWithoutEncryption(found);
  assert.equal(asks('http://example.org'), undefined);
  assert.equal(asks('http://matrix.example.org'), undefined);
  assert.equal(asksAboutEncryption('http://example.org', 'https://other.example', []), 'lookup');
});
