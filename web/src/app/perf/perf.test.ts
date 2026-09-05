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
  // A real bundle file's basename (with its build hash) still survives
  // end-to-end through `safeScriptRef`, unaffected by the long-token rules.
  assert.equal(
    formatLoafScript({
      duration: 120,
      sourceURL: 'https://cdn.example.org/assets/index-Ab3dE7gH.js',
      sourceFunctionName: 'R2',
    }),
    'index-Ab3dE7gH.js#R2:120'
  );
  // No function name: invoker type plus the (safe) invoker. Unlike the real
  // `sourceURL` above, an `invoker` that is itself an http(s) URL collapses
  // all the way to its scheme rather than keeping a basename — nothing in a
  // free-text field legitimately needs a fetchable path, so it gets no more
  // trust than any other URL-shaped text (see `safeLoafText`).
  assert.equal(
    formatLoafScript({
      duration: 30,
      sourceURL: secret,
      invokerType: 'classic-script',
      invoker: secret,
    }),
    'chunk.js#classic-script/https:30'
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
  // Output is capped like every other attr string. `/` breaks up the run so
  // it never reaches either long-token threshold (a plain `'f'.repeat(300)`
  // would trip rule (a) below and collapse to `<id>` instead of exercising
  // the length cap).
  const long = formatLoafScript({
    duration: 1,
    sourceURL: secret,
    sourceFunctionName: 'f/'.repeat(150),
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

test('invoker attribute values never reach the attribution', async () => {
  const { safeLoafText, formatLoafScript, attributeLoaf } = await import('./perf');
  const doc = 'https://chat.example.org/#/home/!room:server';

  // Chromium builds invoker names out of element attributes; only the
  // attribute name survives, the value never does.
  assert.equal(
    safeLoafText('IMG[src="blob:https://chat.example.org/6f1e-4a2b"].onload'),
    'IMG[src].onload'
  );
  assert.equal(
    safeLoafText('SCRIPT[src="https://cdn.example.org/a.js?access_token=SECRET"].onload'),
    'SCRIPT[src].onload'
  );
  assert.equal(
    safeLoafText("A[href='https://chat.example.org/#/home/!room:server'].onclick"),
    'A[href].onclick'
  );
  assert.equal(safeLoafText('IFRAME[src="data:text/html,<b>x</b>"].onload'), 'IFRAME[src].onload');
  // Nested brackets inside the quoted value.
  assert.equal(safeLoafText('A[href="https://x.example/a[1]/b"].onclick'), 'A[href].onclick');
  // Several attributes, and a bare one.
  assert.equal(
    safeLoafText('IMG[id="hero"][src="blob:https://h/u"][hidden].onerror'),
    'IMG[id][src][hidden].onerror'
  );
  // Unquoted values and non-selector free text.
  assert.equal(
    safeLoafText('IMG[src=blob:https://h/u].onreadystatechange'),
    'IMG[src].onreadystatechange'
  );
  assert.equal(
    safeLoafText('XMLHttpRequest.onreadystatechange'),
    'XMLHttpRequest.onreadystatechange'
  );
  assert.equal(safeLoafText('TimerHandler:setTimeout'), 'TimerHandler:setTimeout');
  assert.equal(safeLoafText('Window.requestAnimationFrame'), 'Window.requestAnimationFrame');
  assert.equal(safeLoafText(undefined), '');
  assert.equal(safeLoafText(''), '');
  // A field that is itself a URL is reduced like a source URL.
  assert.equal(safeLoafText('blob:https://chat.example.org/6f1e'), 'blob');
  assert.equal(safeLoafText(doc, doc), 'inline');

  // The same treatment applies to every free-text field of a script entry.
  assert.equal(
    formatLoafScript({
      duration: 90,
      sourceURL: 'https://cdn.example.org/x/chunk.js?access_token=SECRET#frag',
      invokerType: 'event-listener',
      invoker: 'IMG[src="blob:https://chat.example.org/6f1e-4a2b"].onload',
    }),
    'chunk.js#event-listener/IMG[src].onload:90'
  );
  assert.equal(
    formatLoafScript({
      duration: 7,
      sourceFunctionName: 'handler["https://chat.example.org/#/home/!room:server"]',
    }),
    'inline#handler[]:7'
  );

  const leaky = [
    'IMG[src="blob:https://chat.example.org/6f1e-4a2b"].onload',
    "A[href='https://chat.example.org/#/home/!room:server?access_token=SECRET'].onclick",
    'IFRAME[src="data:text/html;base64,YWxlcnQoMSk="].onload',
    'DIV[data-mxc="mxc://chat.example.org/AbCd"].onclick',
    'blob:https://chat.example.org/6f1e-4a2b',
    // Bare Matrix ids, not wrapped in a URL or attribute selector at all —
    // still caught by `ID_LIKE`. A bare hostname with no sigil, scheme or
    // attribute wrapper (e.g. plain `chat.example.org`) is NOT in this list:
    // it is structurally indistinguishable from a dotted property-access
    // chain like `window.matrixcs.crypto`, and per the threat model it can
    // only actually reach this text inside one of the wrapped forms above —
    // see the "dotted chains" and "bare hostname" cases in the test below.
    '!abc123def456:matrix.example.org',
    '@someuser:matrix.example.org',
    // A CSS id/class chain on an element invoker, no URL involved.
    'DIV#!room:server.foo.onclick',
    // Percent-encoded, so a naive scheme/host check never sees the literal
    // `://` or `.` until it is decoded.
    'handler_https%3A%2F%2Fevil.example.com%2Fapi%3Ftoken%3DSuperSecretSessionToken123',
  ];
  const attr = attributeLoaf(
    {
      startTime: 0,
      duration: 200,
      scripts: leaky.map((invoker, i) => ({
        duration: 100 - i,
        invokerType: 'event-listener',
        invoker,
      })),
    } as never,
    doc
  );
  const joined = [...attr, ...leaky.map((t) => safeLoafText(t, doc))].join('\n');
  for (const frag of [
    '://',
    'blob:',
    'data:',
    'mxc:',
    'chat.example.org',
    'evil.example.com',
    '!room:server',
    'access_token',
    'SECRET',
    'AbCd',
    '6f1e',
    'YWxlcnQoMSk=',
    '"',
    "'",
    // Matrix id localparts/room parts must not survive even bare.
    'abc123def456',
    'someuser',
    // The percent-encoded query token, once decoded, must not survive either.
    'SuperSecretSessionToken123',
  ]) {
    assert.ok(!joined.includes(frag), `attribution leaks ${frag}: ${joined}`);
  }
  // The id/class chain collapses to just the tag and the final (handler) segment.
  assert.equal(safeLoafText('DIV#!room:server.foo.onclick'), 'DIV#.onclick');
});

test('safeLoafText clips and decodes before checking for URLs or ids', async () => {
  const { safeLoafText } = await import('./perf');
  // Percent-encoding must not let a scheme/host slip past the checks.
  assert.equal(safeLoafText('blob%3A%2F%2Fchat.example.org%2F6f1e'), 'blob');
  const percentEncoded = safeLoafText(
    'handler_https%3A%2F%2Fevil.example.com%2Fapi%3Ftoken%3DSuperSecretSessionToken123'
  );
  assert.ok(!percentEncoded.includes('evil.example.com'));
  assert.ok(!percentEncoded.includes('SuperSecretSessionToken123'));
  // Malformed percent-encoding must not throw; it degrades instead of leaking.
  assert.doesNotThrow(() => safeLoafText('IMG[src=100%].onload'));

  // Nested (double) percent-encoding: `percentDecode` runs to a fixed point
  // (bounded to 3 passes), so this still fully unwraps to a plain URL, which
  // then collapses entirely to its scheme — not just its host — because a
  // free-text field is never treated as a real script reference.
  assert.equal(safeLoafText('https%253A%252F%252Fevil.example.com%252Fsecrettoken'), 'https');

  // HTML numeric entities and JS-style unicode/hex escapes for `:` are
  // decoded before the structural checks too, whatever form they take.
  assert.equal(safeLoafText('blob&#58;//h/uuid'), 'blob');
  assert.equal(safeLoafText('blob&#x3a;//h/uuid'), 'blob');
  assert.equal(safeLoafText('blob\\u003a//h/uuid'), 'blob');
  assert.equal(safeLoafText('blob\\x3a//h/uuid'), 'blob');
  // An entity for a character outside `:`, `/`, `.`, `@` is left alone (this
  // is not a general entity decoder); the `:` entity next to it still decodes
  // and the resulting `://` still collapses structurally.
  assert.equal(safeLoafText('&#104;ttps&#58;//h/x').includes('h/x'), false);

  // HOSTNAME was removed entirely: a bare hostname is structurally identical
  // to a dotted property-access chain, so both now survive rather than only
  // the identifier surviving sometimes and the hostname over-collapsing.
  assert.equal(safeLoafText('chat.example.org'), 'chat.example.org');
  assert.equal(safeLoafText('window.matrixcs.crypto'), 'window.matrixcs.crypto');
  assert.equal(safeLoafText('foo.bar.baz'), 'foo.bar.baz');
  // The old HOSTNAME rule also missed uppercase hosts; that inconsistency is
  // gone along with the rule, not "fixed" — this is expected to survive.
  assert.equal(safeLoafText('MATRIX.EXAMPLE.ORG'), 'MATRIX.EXAMPLE.ORG');

  // Ordinary identifiers that merely look "long" are never touched: either
  // digit-free, or short of both the 40-char and 24-char/2-digit thresholds.
  assert.equal(safeLoafText('handleLoad'), 'handleLoad');
  assert.equal(safeLoafText('onreadystatechange'), 'onreadystatechange');
  assert.equal(safeLoafText('R2'), 'R2');
  assert.equal(safeLoafText('cve'), 'cve');
  assert.equal(
    safeLoafText('XMLHttpRequest.onreadystatechange'),
    'XMLHttpRequest.onreadystatechange'
  );
  assert.equal(safeLoafText('Window.requestAnimationFrame'), 'Window.requestAnimationFrame');
  assert.equal(safeLoafText('requestAnimationFrame'), 'requestAnimationFrame');
  assert.equal(safeLoafText('useVirtualPaginator2'), 'useVirtualPaginator2');
  assert.equal(safeLoafText('base64ToUint8Array'), 'base64ToUint8Array');
  assert.equal(safeLoafText('sha256Digest'), 'sha256Digest');
  assert.equal(safeLoafText('utf8Encode'), 'utf8Encode');
  assert.equal(safeLoafText('ipv6Format'), 'ipv6Format');
  // A file basename with a short hash is not mistaken for a long opaque token
  // (the "." breaks the run, so neither piece reaches either threshold).
  assert.equal(safeLoafText('index-Ab3dE7gH.js'), 'index-Ab3dE7gH.js');
  // A genuinely long, digit-bearing opaque token still collapses (rule b: 24+
  // chars with 2+ digits).
  assert.equal(safeLoafText('sess_aB3dE5fG7hJ9kL1mN3pQ5r'), '<id>');
  // A 30-char base64-ish token with digits collapses the same way.
  assert.equal(safeLoafText('aGVsbG8gd29ybGQxMjM0NTY3ODk'), '<id>');
  // Rule a: any 40+ char identifier run collapses unconditionally, digits or
  // not — long enough that no plausible function name reaches it.
  assert.equal(safeLoafText('abcdefghijklmnopqrstuvwxyzabcdefghijklmno'), '<id>');

  // IP literals collapse; a single `word:word` pair never looks like one.
  assert.equal(safeLoafText('192.0.2.20'), '<id>');
  assert.equal(safeLoafText('2001:0db8:85a3:0000:0000:8a2e:0370:7334'), '<id>');
  assert.equal(safeLoafText('TimerHandler:setTimeout'), 'TimerHandler:setTimeout');
  assert.equal(safeLoafText('foo:bar'), 'foo:bar');
});

test('the LoAF sanitizer is linear time on an unterminated attribute selector', async () => {
  const { safeLoafText } = await import('./perf');
  // Historically `ATTR_SELECTOR`'s unquoted-value branch could overlap with
  // the surrounding `\s*` on an unterminated bracket, causing catastrophic
  // backtracking. 20 000 chars of `IMG[src=` followed by spaces and never
  // closed must still finish in well under 50 ms.
  const evil = `IMG[src=${' '.repeat(20000)}`;
  const start = Date.now();
  safeLoafText(evil);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 50, `sanitizer took ${elapsed}ms, expected well under 50ms`);
});

test('marks are single use and expire after 60 s', async () => {
  const { takeMark, pruneMarks, MAX_MARK_AGE_MS } = await import('./perf');
  assert.equal(MAX_MARK_AGE_MS, 60000);

  // A fresh mark ends its measure and is consumed by it.
  const marks = new Map<string, number>([['nav', 1000]]);
  assert.equal(takeMark(marks, 'nav', 1400), 1000);
  assert.equal(marks.has('nav'), false);
  assert.equal(takeMark(marks, 'nav', 1400), undefined);

  // A stale mark records nothing and is cleared, so it cannot be reused: this
  // is the 728 s `room-switch` from the production capture.
  const stale = new Map<string, number>([['nav', 1000]]);
  assert.equal(takeMark(stale, 'nav', 1000 + 728_000), undefined);
  assert.equal(stale.has('nav'), false);
  // Exactly at the limit still counts as fresh; one millisecond over does not.
  assert.equal(takeMark(new Map([['nav', 0]]), 'nav', MAX_MARK_AGE_MS), 0);
  assert.equal(takeMark(new Map([['nav', 0]]), 'nav', MAX_MARK_AGE_MS + 1), undefined);
  assert.equal(takeMark(new Map([['nav', Number.NaN]]), 'nav', 10), undefined);
  assert.equal(takeMark(new Map(), 'nav', 10), undefined);

  // Marks whose end never fires are pruned rather than left to accumulate, but
  // pruning uses the longest cap any caller uses (15 min, for the offline-queue
  // `send:sent` measure) rather than the 60 s default, so a mark still within
  // its own measure's window is never pruned out from under it.
  const { SEND_SENT_MAX_AGE_MS } = await import('./perf');
  const many = new Map<string, number>([
    ['nav', 0],
    ['send:inflight:a', 50_000],
    ['send:inflight:b', SEND_SENT_MAX_AGE_MS - 1000],
  ]);
  pruneMarks(many, SEND_SENT_MAX_AGE_MS + 100_000);
  assert.deepEqual([...many.keys()], ['send:inflight:b']);
});

test('perfMeasure accepts a per-call maxAgeMs, longer than the default cap', async () => {
  const perf = await import('./perf');
  // The module only records when the flag is enabled, which it never is under
  // node:test; exercise the underlying primitive directly instead, the same
  // way perfMeasure would use it.
  const { takeMark, MAX_MARK_AGE_MS, SEND_SENT_MAX_AGE_MS } = perf;
  assert.ok(SEND_SENT_MAX_AGE_MS > MAX_MARK_AGE_MS);
  const at = MAX_MARK_AGE_MS + 5000; // stale for the default cap...
  assert.equal(takeMark(new Map([['m', 0]]), 'm', at), undefined);
  // ...but fresh enough under the longer `send:sent` cap.
  assert.equal(takeMark(new Map([['m', 0]]), 'm', at, SEND_SENT_MAX_AGE_MS), 0);
});

test('perfHasMark accepts an optional maxAgeMs, defaulting to MAX_MARK_AGE_MS', async () => {
  const { perfHasMark } = await import('./perf');
  // The probe is never enabled under node:test, so no mark is ever actually
  // set (see the comment on the previous test) — this just exercises the
  // signature: a missing mark is `false` under any cap, default or custom.
  assert.equal(perfHasMark('nav'), false);
  assert.equal(perfHasMark('nav', 15 * 60 * 1000), false);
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
