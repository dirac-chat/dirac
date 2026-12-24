import assert from 'node:assert/strict';
import test from 'node:test';
import { pageMayEndUnheard } from './ways';

const inPage = (page: object) =>
  Object.defineProperty(globalThis, 'window', { configurable: true, value: page });

test('every app writes a draft down as it is typed, and a browser when the page goes', () => {
  inPage({});
  assert.equal(pageMayEndUnheard(), false);
  inPage({ __TAURI_INTERNALS__: {} });
  assert.equal(pageMayEndUnheard(), true);
});
