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
// Top-level keys of the persisted localStorage payload.
const ALLOWED_LOG_KEYS = new Set(['v', 'records']);
const FORBIDDEN_FRAGMENTS = ['body', 'content', 'sender', 'displayname', 'avatar', 'mxc', 'url'];

const assertRecordShape = (record: Record<string, unknown>) => {
  for (const key of Object.keys(record)) {
    assert.ok(ALLOWED_RECORD_KEYS.has(key), `unexpected record key ${key}`);
  }
  for (const key of Object.keys((record.ctx ?? {}) as object)) {
    assert.ok(ALLOWED_CONTEXT_KEYS.has(key), `unexpected context key ${key}`);
  }
};

const rec = (t: number, extra: Record<string, unknown> = {}) => ({
  t,
  kind: 'loaf',
  dur: 60,
  ctx: { room: 'h', visible: true },
  ...extra,
});

test('perf module records carry no content-bearing keys', async () => {
  const mod = await import('./perf');
  // Module is disabled outside a browser; the exports must still be callable.
  assert.equal(mod.perfEnabled(), false);
  mod.perfMark('x');
  mod.perfMeasure('x', 'x');
  mod.perfSetContext('room', '!abc:example.org');
  mod.perfCommit('id', 'update', 100);
  mod.perfInstall();

  const record = {
    t: 1,
    kind: 'loaf',
    dur: 60,
    name: 'n',
    block: 10,
    attr: ['a#b:1'],
    ctx: {
      room: 'h',
      enc: true,
      direct: true,
      sync: 'SYNCING',
      indexer: 'idle',
      outbox: 0,
      window: 80,
      focus: 'other',
      visible: true,
    },
  };
  const sessionRecord = {
    t: 0,
    kind: 'session',
    dur: 0,
    name: 'start',
    attr: ['epoch:1', 'salted:1'],
    ctx: {},
  };
  assertRecordShape(record);
  assertRecordShape(sessionRecord);
  for (const key of [...ALLOWED_RECORD_KEYS, ...ALLOWED_CONTEXT_KEYS, ...ALLOWED_LOG_KEYS]) {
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

test('mergeRecords keeps the newest `cap` records, existing first', async () => {
  const { mergeRecords } = await import('./perf');
  const existing = [rec(1), rec(2), rec(3)] as never[];
  const incoming = [rec(10), rec(11)] as never[];

  assert.deepEqual(
    mergeRecords(existing, incoming, 10).map((r) => r.t),
    [1, 2, 3, 10, 11]
  );
  // Over the cap: oldest of `existing` go first.
  assert.deepEqual(
    mergeRecords(existing, incoming, 4).map((r) => r.t),
    [2, 3, 10, 11]
  );
  // Incoming alone exceeds the cap: only its tail survives.
  assert.deepEqual(
    mergeRecords(existing, incoming, 1).map((r) => r.t),
    [11]
  );
  assert.deepEqual(mergeRecords(existing, incoming, 0), []);
  assert.deepEqual(mergeRecords([], [], 5), []);
  // Inputs are not mutated.
  assert.equal(existing.length, 3);
  assert.equal(incoming.length, 2);
});

test('serializeForStorage round-trips through parseStoredLog', async () => {
  const { serializeForStorage, parseStoredLog } = await import('./perf');
  const records = [
    rec(1, { name: 'n', block: 10, attr: ['a#b:1'] }),
    { t: 2, kind: 'session', dur: 0, name: 'start', ctx: {} },
    rec(3, { ctx: { indexer: 'live', focus: 'composer', outbox: 2, window: 40 } }),
  ] as never[];
  const raw = serializeForStorage(records);
  const parsed = JSON.parse(raw);
  for (const key of Object.keys(parsed)) {
    assert.ok(ALLOWED_LOG_KEYS.has(key), `unexpected log key ${key}`);
  }
  assert.deepEqual(parseStoredLog(raw, 6000), records);
  // Cap applies on read too, newest kept.
  assert.deepEqual(
    parseStoredLog(raw, 2).map((r) => r.t),
    [2, 3]
  );
});

test('serializeForStorage drops keys outside the record shape', async () => {
  const { serializeForStorage, sanitizeRecord } = await import('./perf');
  const smuggled = rec(1, {
    body: 'hello',
    ctx: { room: 'h', sender: '@a:b', content: { body: 'x' } },
  });
  const parsed = JSON.parse(serializeForStorage([smuggled] as never[]));
  assert.equal(parsed.records.length, 1);
  assertRecordShape(parsed.records[0]);
  assert.equal('body' in parsed.records[0], false);
  assert.equal('sender' in parsed.records[0].ctx, false);
  // The projection is the same function used on read.
  assert.deepEqual(sanitizeRecord(smuggled), { t: 1, kind: 'loaf', dur: 60, ctx: { room: 'h' } });
  // Wrong types and unknown kinds are rejected outright.
  assert.equal(sanitizeRecord(rec(1, { kind: 'bogus' })), null);
  assert.equal(sanitizeRecord(rec(1, { dur: 'slow' })), null);
  assert.equal(sanitizeRecord(rec(Number.NaN)), null);
  assert.equal(sanitizeRecord(null), null);
  assert.equal(sanitizeRecord('x'), null);
  // Non-string attr entries and unknown enum values are dropped, not rejected.
  assert.deepEqual(
    sanitizeRecord(rec(1, { attr: ['ok', 5], ctx: { indexer: 'nope', focus: 'other' } })),
    {
      t: 1,
      kind: 'loaf',
      dur: 60,
      attr: ['ok'],
      ctx: { focus: 'other' },
    }
  );
});

test('sanitizeRecord caps strings and validates sync state', async () => {
  const { sanitizeRecord, MAX_STRING_LENGTH } = await import('./perf');
  const long = 'x'.repeat(MAX_STRING_LENGTH + 50);
  const out = sanitizeRecord(
    rec(1, { name: long, attr: [long, 'ok'], ctx: { room: long, sync: 'SYNCING' } })
  );
  assert.ok(out);
  assert.equal(out.name?.length, MAX_STRING_LENGTH);
  assert.deepEqual(
    out.attr?.map((a) => a.length),
    [MAX_STRING_LENGTH, 2]
  );
  assert.equal(out.ctx.room?.length, MAX_STRING_LENGTH);
  assert.equal(out.ctx.sync, 'SYNCING');
  for (const s of ['PREPARED', 'ERROR', 'RECONNECTING', 'CATCHUP', 'STOPPED']) {
    assert.equal(sanitizeRecord(rec(1, { ctx: { sync: s } }))?.ctx.sync, s);
  }
  // Unknown sync strings are dropped, never stored verbatim.
  assert.equal(
    'sync' in (sanitizeRecord(rec(1, { ctx: { sync: 'hello world' } }))?.ctx ?? {}),
    false
  );
});

test('safeScriptRef never leaks query, fragment, host or non-file URLs', async () => {
  const { safeScriptRef } = await import('./perf');
  const doc = 'https://chat.example.org/#/home/!room:server';
  assert.equal(
    safeScriptRef('https://cdn.example.org/a/b/chunk-abc.js?access_token=x#frag'),
    'chunk-abc.js'
  );
  assert.equal(safeScriptRef('https://cdn.example.org/chunk.js#/home/!room:server'), 'chunk.js');
  assert.equal(safeScriptRef('data:text/javascript;base64,YWxlcnQoMSk='), 'data');
  assert.equal(safeScriptRef('blob:https://chat.example.org/6f1e-4a2b'), 'blob');
  assert.equal(safeScriptRef('chrome-extension://abcdef/content.js'), 'chrome-extension');
  assert.equal(safeScriptRef(doc, doc), 'inline');
  assert.equal(safeScriptRef('https://chat.example.org/', doc), 'inline');
  assert.equal(safeScriptRef('https://chat.example.org/'), 'inline');
  assert.equal(safeScriptRef(''), 'inline');
  assert.equal(safeScriptRef(undefined), 'inline');
  assert.equal(safeScriptRef('file:///C:/app/dist/index.js'), 'index.js');
});

test('formatLoafScript and attributeLoaf carry no URL state', async () => {
  const { formatLoafScript, attributeLoaf } = await import('./perf');
  const doc = 'https://chat.example.org/#/home/!room:server';
  const secret = 'https://cdn.example.org/x/chunk.js?access_token=SECRET#frag';
  assert.equal(
    formatLoafScript({ duration: 12.4, sourceURL: secret, sourceFunctionName: 'render' }),
    'chunk.js#render:12'
  );
  // No function name: invoker type plus the (safe) invoker.
  assert.equal(
    formatLoafScript({
      duration: 30,
      sourceURL: secret,
      invokerType: 'classic-script',
      invoker: secret,
    }),
    'chunk.js#classic-script/chunk.js:30'
  );
  // Inline script invoked by the document URL, which holds the hash route.
  assert.equal(
    formatLoafScript({ duration: 30, invokerType: 'classic-script', invoker: doc }, doc),
    'inline#classic-script/inline:30'
  );
  assert.equal(
    formatLoafScript({ duration: 5, sourceURL: 'data:text/javascript;base64,YWxlcnQoMSk=' }),
    'data#?:5'
  );
  assert.equal(
    formatLoafScript({
      duration: 5,
      sourceURL: 'blob:https://chat.example.org/6f1e',
      invokerType: 'module-script',
      invoker: 'blob:https://chat.example.org/6f1e',
    }),
    'blob#module-script/blob:5'
  );
  // Non-URL invokers (element/callback descriptions) are kept.
  assert.equal(
    formatLoafScript({
      duration: 5,
      sourceURL: secret,
      invokerType: 'user-callback',
      invoker: 'TimerHandler:setTimeout',
    }),
    'chunk.js#user-callback/TimerHandler:setTimeout:5'
  );
  // Output is capped like every other attr string.
  const long = formatLoafScript({
    duration: 1,
    sourceURL: secret,
    sourceFunctionName: 'f'.repeat(300),
  });
  assert.equal(long.length, 120);

  const attr = attributeLoaf(
    {
      startTime: 100,
      duration: 80,
      renderStart: 150,
      styleAndLayoutStart: 160,
      scripts: [
        { duration: 10, sourceURL: secret, sourceFunctionName: 'a' },
        { duration: 40, invokerType: 'classic-script', invoker: doc },
        {
          duration: 20,
          sourceURL: 'blob:https://chat.example.org/1',
          invokerType: 'module-script',
          invoker: 'blob:https://chat.example.org/1',
        },
      ],
    } as never,
    doc
  );
  assert.deepEqual(attr, [
    'inline#classic-script/inline:40',
    'blob#module-script/blob:20',
    'chunk.js#a:10',
    'render:30',
    'layout:20',
  ]);
  const joined = attr.join('\n');
  for (const frag of ['SECRET', 'access_token', '!room:server', '#/home', 'example.org', 'frag']) {
    assert.ok(!joined.includes(frag), `attribution leaks ${frag}`);
  }
});

test('allSalted is true only when every session record was salted', async () => {
  const { allSalted } = await import('./perf');
  const session = (t: number, salted: string | null) => ({
    t,
    kind: 'session',
    dur: 0,
    name: 'start',
    attr: salted ? [`epoch:${t}`, salted] : [`epoch:${t}`],
    ctx: {},
  });
  assert.equal(allSalted([] as never[]), false);
  assert.equal(allSalted([rec(1)] as never[]), false);
  assert.equal(allSalted([session(1, 'salted:1'), rec(2)] as never[]), true);
  assert.equal(allSalted([session(1, 'salted:1'), session(2, 'salted:1')] as never[]), true);
  assert.equal(allSalted([session(1, 'salted:1'), session(2, 'salted:0')] as never[]), false);
  // A session without the flag (older or hand-edited log) counts as unsalted.
  assert.equal(allSalted([session(1, null), session(2, 'salted:1')] as never[]), false);
});

test('parseStoredLog tolerates garbage', async () => {
  const { parseStoredLog } = await import('./perf');
  assert.deepEqual(parseStoredLog(null, 10), []);
  assert.deepEqual(parseStoredLog(undefined, 10), []);
  assert.deepEqual(parseStoredLog('', 10), []);
  assert.deepEqual(parseStoredLog('not json', 10), []);
  assert.deepEqual(parseStoredLog('[]', 10), []);
  assert.deepEqual(parseStoredLog('{"v":1}', 10), []);
  assert.deepEqual(
    parseStoredLog('{"v":2,"records":[{"t":1,"kind":"loaf","dur":1,"ctx":{}}]}', 10),
    []
  );
  assert.deepEqual(
    parseStoredLog(
      '{"v":1,"records":[null,1,"x",{"t":1,"kind":"loaf","dur":1,"ctx":{}},{"t":"a"}]}',
      10
    ),
    [{ t: 1, kind: 'loaf', dur: 1, ctx: {} }]
  );
});
