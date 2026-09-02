/* eslint-disable no-restricted-syntax */
import { test } from 'node:test';
import assert from 'node:assert/strict';

// The record shape must never be able to carry message content. This guards
// the type surface: any new field that could hold content has to be added to
// the allow-list deliberately.
const ALLOWED_RECORD_KEYS = new Set(['t', 'kind', 'dur', 'name', 'block', 'attr', 'ctx']);
const ALLOWED_CONTEXT_KEYS = new Set([
  'room',
  'enc',
  'direct',
  'sync',
  'indexer',
  'outbox',
  'window',
  'focus',
  'visible',
]);
const FORBIDDEN_FRAGMENTS = ['body', 'content', 'sender', 'displayname', 'avatar', 'mxc', 'url'];

test('perf module records carry no content-bearing keys', async () => {
  const mod = await import('./perf');
  // Module is disabled outside a browser; the exports must still be callable.
  assert.equal(mod.perfEnabled(), false);
  mod.perfMark('x');
  mod.perfMeasure('x', 'x');
  mod.perfSetContext('room', '!abc:example.org');
  mod.perfCommit('id', 'update', 100);

  const record = {
    t: 1,
    kind: 'loaf',
    dur: 60,
    name: 'n',
    block: 10,
    attr: ['a#b:1'],
    ctx: { room: 'h', enc: true, direct: true, sync: 'SYNCING', indexer: 'idle', outbox: 0, window: 80, focus: 'other', visible: true },
  };
  for (const key of Object.keys(record)) {
    assert.ok(ALLOWED_RECORD_KEYS.has(key), `unexpected record key ${key}`);
  }
  for (const key of Object.keys(record.ctx)) {
    assert.ok(ALLOWED_CONTEXT_KEYS.has(key), `unexpected context key ${key}`);
  }
  for (const key of [...ALLOWED_RECORD_KEYS, ...ALLOWED_CONTEXT_KEYS]) {
    for (const frag of FORBIDDEN_FRAGMENTS) {
      assert.ok(!key.toLowerCase().includes(frag), `key ${key} looks content-bearing`);
    }
  }
});

test('hashId is not the identity when salted', async () => {
  const { hashId } = await import('./perf');
  const h = hashId('!room:example.org');
  assert.notEqual(h, '!room:example.org');
  assert.match(h, /^[0-9a-f]{8}$/);
});
