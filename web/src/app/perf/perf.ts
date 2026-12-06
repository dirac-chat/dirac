/*
 * Flag-gated performance probe.
 *
 * Enabled when localStorage `dirac_perf` is "1" (or the URL contains `perf=1`,
 * which also sets the flag). When disabled every export is a cheap no-op.
 *
 * Records only timings, counts, flags and script attribution. There is no code
 * path here that reads event content, sender ids, display names or media. Room
 * ids are replaced by a salted hash unless `dirac_perf_raw_ids` is "1".
 *
 * While the flag is on the ring buffer is persisted to localStorage
 * (`dirac_perf_log`) so a capture survives reloads: written on `pagehide`, when
 * the tab becomes hidden, and every 30 s when new records were added. It is
 * restored on install, capped at the ring size (newest kept), and every session
 * starts with a `session` record so dumps show reload boundaries. With
 * `dirac_perf_raw_ids` on nothing is persisted or restored: raw ids are for
 * synthetic accounts and must not sit on disk.
 *
 * Console API when enabled: `window.__diracPerf` with `dump()`, `summary()`,
 * `clear()`, `persisted()`, `mark()`, `measure()`.
 */

export type PerfKind =
  | 'loaf' // long animation frame (Chromium 123+)
  | 'longtask' // fallback
  | 'event' // Event Timing API entry over threshold
  | 'measure' // named user-timing measure
  | 'commit' // React Profiler commit
  | 'heap' // periodic heap sample
  | 'session'; // page load marker (dur 0, name 'start', attr epoch/salted)

export type PerfContext = {
  room?: string;
  enc?: boolean;
  direct?: boolean;
  sync?: string;
  indexer?: 'idle' | 'live' | 'backfill';
  outbox?: number;
  window?: number;
  focus?: 'composer' | 'timeline' | 'other';
  visible?: boolean;
};

export type PerfRecord = {
  /** ms since navigation start (restarts at 0 on every reload; see `session`) */
  t: number;
  kind: PerfKind;
  /** duration in ms (or bytes for heap) */
  dur: number;
  name?: string;
  /** blocking duration for long frames */
  block?: number;
  /** script attribution for long frames: "file#function" strings */
  attr?: string[];
  ctx: PerfContext;
};

export const RING_SIZE = 6000;
const LOAF_THRESHOLD_MS = 50;
const EVENT_THRESHOLD_MS = 48;
const COMMIT_THRESHOLD_MS = 4;
const PERSIST_INTERVAL_MS = 30000;
/** Upper bound for `name` and every `attr` string, applied on push and on storage. */
export const MAX_STRING_LENGTH = 120;

const FLAG_KEY = 'dirac_perf';
const RAW_IDS_KEY = 'dirac_perf_raw_ids';
export const SALT_KEY = 'dirac_perf_salt';
export const LOG_KEY = 'dirac_perf_log';
const LOG_VERSION = 1;

const KINDS: ReadonlySet<string> = new Set([
  'loaf',
  'longtask',
  'event',
  'measure',
  'commit',
  'heap',
  'session',
]);
const INDEXER_STATES: ReadonlySet<string> = new Set(['idle', 'live', 'backfill']);
/** Sync labels accepted in performance records from older builds. */
const SYNC_STATES: ReadonlySet<string> = new Set([
  'PREPARED',
  'SYNCING',
  'ERROR',
  'RECONNECTING',
  'CATCHUP',
  'STOPPED',
]);
const FOCUS_STATES: ReadonlySet<string> = new Set(['composer', 'timeline', 'other']);

const hasWindow = typeof window !== 'undefined';

const readFlag = (key: string): boolean => {
  if (!hasWindow) return false;
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
};

const urlHasPerfFlag = (): boolean => {
  if (!hasWindow) return false;
  const { search, hash } = window.location;
  return /[?&#]perf=1(&|$)/.test(search) || /[?&#]perf=1(&|$)/.test(hash);
};

let enabled = false;
if (hasWindow) {
  if (urlHasPerfFlag()) {
    try {
      window.localStorage.setItem(FLAG_KEY, '1');
    } catch {
      // ignore
    }
  }
  enabled = readFlag(FLAG_KEY);
}

export const perfEnabled = (): boolean => enabled;

const rawIds = readFlag(RAW_IDS_KEY);

// The salt lives in localStorage (not sessionStorage) so the room hash is the
// same across reloads and the persisted log stays comparable within a capture.
let salt = '';
if (enabled) {
  try {
    salt = window.localStorage.getItem(SALT_KEY) ?? '';
    if (!salt) {
      salt = Math.random().toString(36).slice(2);
      window.localStorage.setItem(SALT_KEY, salt);
    }
  } catch {
    salt = 'nosalt';
  }
}

/** FNV-1a 32-bit hash, hex. Not cryptographic; enough to unlink room ids. */
export const hashId = (id: string): string => {
  if (rawIds) return id;
  let h = 0x811c9dc5;
  const s = salt + id;
  /* eslint-disable no-bitwise */
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  /* eslint-enable no-bitwise */
  return h.toString(16).padStart(8, '0');
};

/* ---------------------------------------------------------------------------
 * Pure helpers (unit-tested; no browser access).
 * ------------------------------------------------------------------------- */

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const clip = (s: string): string =>
  s.length > MAX_STRING_LENGTH ? s.slice(0, MAX_STRING_LENGTH) : s;

const sanitizeContext = (value: unknown): PerfContext => {
  const out: PerfContext = {};
  if (!value || typeof value !== 'object') return out;
  const c = value as Record<string, unknown>;
  if (typeof c.room === 'string') out.room = clip(c.room);
  if (typeof c.enc === 'boolean') out.enc = c.enc;
  if (typeof c.direct === 'boolean') out.direct = c.direct;
  if (typeof c.sync === 'string' && SYNC_STATES.has(c.sync)) out.sync = c.sync;
  if (typeof c.indexer === 'string' && INDEXER_STATES.has(c.indexer)) {
    out.indexer = c.indexer as PerfContext['indexer'];
  }
  if (isFiniteNumber(c.outbox)) out.outbox = c.outbox;
  if (isFiniteNumber(c.window)) out.window = c.window;
  if (typeof c.focus === 'string' && FOCUS_STATES.has(c.focus)) {
    out.focus = c.focus as PerfContext['focus'];
  }
  if (typeof c.visible === 'boolean') out.visible = c.visible;
  return out;
};

/**
 * Project an untrusted value onto the record shape. Only the known keys survive,
 * with their expected types; anything else is dropped. Used both when reading
 * the persisted log back and when writing it, so storage can never carry keys
 * the record type does not declare. Returns null for anything unusable.
 */
export const sanitizeRecord = (value: unknown): PerfRecord | null => {
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  if (!isFiniteNumber(r.t) || !isFiniteNumber(r.dur)) return null;
  if (typeof r.kind !== 'string' || !KINDS.has(r.kind)) return null;
  const out: PerfRecord = {
    t: r.t,
    kind: r.kind as PerfKind,
    dur: r.dur,
    ctx: sanitizeContext(r.ctx),
  };
  if (typeof r.name === 'string') out.name = clip(r.name);
  if (isFiniteNumber(r.block)) out.block = r.block;
  if (Array.isArray(r.attr)) {
    const attr = r.attr.filter((a): a is string => typeof a === 'string').map(clip);
    if (attr.length) out.attr = attr;
  }
  return out;
};

/**
 * True when every `session` record says its room ids were salted, and there is
 * at least one such record. A buffer holding any session captured with raw ids
 * (or a session without the flag) is reported as unsalted.
 */
export const allSalted = (records: readonly PerfRecord[]): boolean => {
  const sessions = records.filter((r) => r.kind === 'session');
  if (sessions.length === 0) return false;
  return sessions.every((s) => s.attr?.includes('salted:1'));
};

/**
 * Concatenate `existing` (older, e.g. restored from storage) and `incoming`
 * (newer) and keep at most `cap` records from the end. Order within each input
 * is preserved; neither input is mutated.
 */
export const mergeRecords = (
  existing: readonly PerfRecord[],
  incoming: readonly PerfRecord[],
  cap: number
): PerfRecord[] => {
  const limit = Math.max(0, Math.floor(cap));
  if (limit === 0) return [];
  const total = existing.length + incoming.length;
  if (total <= limit) return [...existing, ...incoming];
  if (incoming.length >= limit) return incoming.slice(incoming.length - limit);
  const fromExisting = limit - incoming.length;
  return [...existing.slice(existing.length - fromExisting), ...incoming];
};

/** JSON payload written to storage. Every record is re-projected first. */
export const serializeForStorage = (records: readonly PerfRecord[]): string => {
  const clean: PerfRecord[] = [];
  records.forEach((r) => {
    const s = sanitizeRecord(r);
    if (s) clean.push(s);
  });
  return JSON.stringify({ v: LOG_VERSION, records: clean });
};

/**
 * Parse a stored payload. Tolerates garbage (returns []), drops entries that do
 * not fit the record shape and keeps at most `cap` records from the end.
 */
export const parseStoredLog = (raw: string | null | undefined, cap: number): PerfRecord[] => {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const { v, records } = parsed as { v?: unknown; records?: unknown };
  if (v !== LOG_VERSION || !Array.isArray(records)) return [];
  const clean: PerfRecord[] = [];
  records.forEach((entry) => {
    const s = sanitizeRecord(entry);
    if (s) clean.push(s);
  });
  return mergeRecords([], clean, cap);
};

/* ---------------------------------------------------------------------------
 * Ring buffer.
 * ------------------------------------------------------------------------- */

const ring: PerfRecord[] = [];
const ctx: PerfContext = {};
const marks = new Map<string, number>();

/** Set when records were added since the last successful write. */
let dirty = false;
/** Records loaded from storage at install; exposed as `persisted()`. */
let persistedCount = 0;

const now = (): number => (hasWindow ? performance.now() : 0);

const classifyFocus = (): PerfContext['focus'] => {
  if (!hasWindow) return undefined;
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body) return 'other';
  if (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')
    return 'composer';
  if (el.closest('[data-perf-timeline]')) return 'timeline';
  return 'other';
};

const push = (rec: Omit<PerfRecord, 'ctx' | 't'> & { t?: number }): void => {
  if (!enabled) return;
  const record: PerfRecord = {
    t: Math.round(rec.t ?? now()),
    kind: rec.kind,
    dur: Math.round(rec.dur * 10) / 10,
    ctx: { ...ctx, focus: classifyFocus(), visible: document.visibilityState === 'visible' },
  };
  if (rec.name) record.name = clip(rec.name);
  if (rec.block !== undefined) record.block = Math.round(rec.block);
  if (rec.attr && rec.attr.length) record.attr = rec.attr.map(clip);
  ring.push(record);
  if (ring.length > RING_SIZE) ring.splice(0, ring.length - RING_SIZE);
  dirty = true;
};

/* ---------------------------------------------------------------------------
 * Persistence.
 * ------------------------------------------------------------------------- */

const writeLog = (records: readonly PerfRecord[]): boolean => {
  try {
    window.localStorage.setItem(LOG_KEY, serializeForStorage(records));
    return true;
  } catch {
    return false;
  }
};

/**
 * Write the ring to storage if anything changed. On a failed write (quota) the
 * newest half is tried once more; after that the attempt is abandoned silently
 * and retried at the next trigger. Nothing is written once the flag is gone,
 * and nothing is ever written while raw ids are on.
 */
const persistNow = (force = false): void => {
  if (!enabled || !hasWindow || rawIds) return;
  if (!dirty && !force) return;
  if (!readFlag(FLAG_KEY)) return;
  if (writeLog(ring)) {
    dirty = false;
    return;
  }
  const half = ring.slice(Math.floor(ring.length / 2));
  if (half.length < ring.length && writeLog(half)) {
    dirty = false;
  }
};

const removeLog = (): void => {
  try {
    window.localStorage.removeItem(LOG_KEY);
  } catch {
    // ignore
  }
};

const readLog = (): PerfRecord[] => {
  try {
    return parseStoredLog(window.localStorage.getItem(LOG_KEY), RING_SIZE);
  } catch {
    return [];
  }
};

let persistenceInstalled = false;

const installPersistence = (): void => {
  if (!enabled || !hasWindow || persistenceInstalled) return;
  persistenceInstalled = true;

  // Restore, then start this session with a marker so reload boundaries are
  // visible in dumps. Records pushed before install (early commits) stay after
  // the marker. With raw ids on the log is neither read nor written.
  const stored = rawIds ? [] : readLog();
  persistedCount = stored.length;
  const early = ring.splice(0, ring.length);
  const marker: PerfRecord = {
    t: Math.round(now()),
    kind: 'session',
    dur: 0,
    name: 'start',
    attr: [`epoch:${Date.now()}`, `salted:${rawIds ? 0 : 1}`],
    ctx: { ...ctx, visible: document.visibilityState === 'visible' },
  };
  ring.push(...mergeRecords(stored, [marker, ...early], RING_SIZE));
  dirty = true;
  if (rawIds) return;

  // Unload paths write synchronously (there is no later). The periodic write
  // waits for an idle slot so serializing the ring does not itself show up as
  // a long frame while the user is active.
  window.addEventListener('pagehide', () => persistNow());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistNow();
  });
  const idle = (
    window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    }
  ).requestIdleCallback;
  window.setInterval(() => {
    if (!dirty) return;
    if (typeof idle === 'function') idle(() => persistNow(), { timeout: PERSIST_INTERVAL_MS });
    else persistNow();
  }, PERSIST_INTERVAL_MS);
};

/* ---------------------------------------------------------------------------
 * Public recording API.
 * ------------------------------------------------------------------------- */

export const perfSetContext = <K extends keyof PerfContext>(
  key: K,
  value: PerfContext[K]
): void => {
  if (!enabled) return;
  if (key === 'room' && typeof value === 'string') {
    ctx.room = hashId(value);
    return;
  }
  if (key === 'sync' && typeof value === 'string' && !SYNC_STATES.has(value)) {
    delete ctx.sync;
    return;
  }
  ctx[key] = value;
};

/**
 * A start mark older than this is stale and its measure is discarded rather
 * than recorded. This is not about reuse: a mark is single-use (see
 * `takeMark`), so an abandoned start can never feed a later, unrelated end.
 * The actual failure mode is the SAME end firing far later than expected — a
 * backgrounded or OS-suspended tab can leave a mark waiting for minutes, and
 * a `room-switch` end once fired 728 s after its own start that way in a
 * production capture. Without this cap that gap gets recorded as if it were a
 * real duration. This is the default cap; a caller with a legitimately longer
 * window (see `SEND_SENT_MAX_AGE_MS`) passes its own via `perfMeasure`'s
 * `maxAgeMs` option.
 */
export const MAX_MARK_AGE_MS = 60000;

/**
 * `send:sent` measures from the local echo to the server ack, which can sit in
 * the offline outbox far longer than `MAX_MARK_AGE_MS` while disconnected.
 * This is the longest per-call cap in use, so `pruneMarks` uses it too — a
 * mark still within this window must survive pruning no matter which measure
 * will eventually consume it.
 */
export const SEND_SENT_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * Consume `name` from `store`. A mark is single-use: it is removed whether or
 * not it is still fresh, so the same start can never end two measures. Returns
 * the start time, or undefined when the mark is missing or older than
 * `maxAgeMs` (default `MAX_MARK_AGE_MS`).
 */
export const takeMark = (
  store: Map<string, number>,
  name: string,
  at: number,
  maxAgeMs: number = MAX_MARK_AGE_MS
): number | undefined => {
  const start = store.get(name);
  if (start === undefined) return undefined;
  store.delete(name);
  if (!isFiniteNumber(start) || at - start > maxAgeMs) return undefined;
  return start;
};

/**
 * Drop marks whose end never fired, so abandoned starts cannot accumulate (the
 * per-transaction `send:inflight:*` marks would otherwise grow without
 * bound). Prunes at `SEND_SENT_MAX_AGE_MS`, the longest cap any caller uses,
 * so a mark is never pruned out from under a measure that is still entitled
 * to read it — a per-call cap shorter than that is enforced by `takeMark` at
 * measure time instead.
 */
export const pruneMarks = (store: Map<string, number>, at: number): void => {
  store.forEach((start, name) => {
    if (!isFiniteNumber(start) || at - start > SEND_SENT_MAX_AGE_MS) store.delete(name);
  });
};

export const perfMark = (name: string): void => {
  if (!enabled) return;
  const at = now();
  pruneMarks(marks, at);
  marks.set(name, at);
};

/**
 * Record a measure from a previous mark. When `afterPaint` is set the end time
 * is taken after two animation frames, approximating the next paint. The mark
 * is consumed here; a mark older than `options.maxAgeMs` (default
 * `MAX_MARK_AGE_MS`) is discarded and nothing is recorded.
 */
export const perfMeasure = (
  name: string,
  startMark: string,
  afterPaint = false,
  options: { maxAgeMs?: number } = {}
): void => {
  if (!enabled) return;
  const start = takeMark(marks, startMark, now(), options.maxAgeMs ?? MAX_MARK_AGE_MS);
  if (start === undefined) return;
  let done = false;
  const finish = (suffix = '') => {
    if (done) return;
    done = true;
    push({ kind: 'measure', name: name + suffix, dur: now() - start, t: start });
  };
  if (!afterPaint) {
    finish();
    return;
  }
  // Hidden tabs never run animation frames; fall back so the measure still lands.
  const timer = window.setTimeout(() => finish(':nopaint'), 500);
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      window.clearTimeout(timer);
      finish();
    })
  );
};

/**
 * True only for a mark that is still fresh enough to end a measure. Accepts
 * an optional `maxAgeMs` (default `MAX_MARK_AGE_MS`) for symmetry with
 * `perfMeasure`'s own `maxAgeMs` option — a caller checking a mark ahead of a
 * longer-lived measure (e.g. `send:sent`) should use the same cap here.
 */
export const perfHasMark = (name: string, maxAgeMs: number = MAX_MARK_AGE_MS): boolean => {
  const start = marks.get(name);
  return start !== undefined && now() - start <= maxAgeMs;
};

export const perfCommit = (id: string, phase: string, actualDuration: number): void => {
  if (!enabled || actualDuration < COMMIT_THRESHOLD_MS) return;
  push({ kind: 'commit', name: `${id}:${phase}`, dur: actualDuration });
};

export type LoafScript = {
  duration: number;
  sourceURL?: string;
  sourceFunctionName?: string;
  invoker?: string;
  invokerType?: string;
};
export type LoafEntry = PerformanceEntry & {
  blockingDuration?: number;
  renderStart?: number;
  styleAndLayoutStart?: number;
  scripts?: LoafScript[];
};

const URL_LIKE = /^(?:[a-z][a-z0-9+.-]*:\/\/|data:|blob:|javascript:)/i;

/**
 * Threat model for everything below. LoAF free text is composed of: (a) JS
 * function names from our own bundle, (b) Chromium invoker strings built from
 * element tag/attribute selectors and handler names, (c) script URLs. User
 * content can reach this text only through DOM attribute values, element
 * ids/classes, and URLs (including percent-encoded ones) — never as a bare
 * identifier we happen to print. Function names are not attacker-controlled,
 * so we do not try to detect arbitrary "secret-looking" identifiers; we only
 * collapse the structural shapes (URLs, attribute values, ids) user content
 * actually arrives in.
 */

/**
 * Hard cap on the raw input to every regex below, applied before any of them
 * run. An unterminated bracket (`IMG[src=` followed by thousands of spaces,
 * never closed) drove `ATTR_SELECTOR`'s old unquoted-value branch into
 * catastrophic backtracking; clipping first bounds every regex here to a
 * fixed, small amount of work regardless of what a LoAF entry contains.
 */
const RAW_INPUT_CAP = 512;
const clipRaw = (s: string): string => (s.length > RAW_INPUT_CAP ? s.slice(0, RAW_INPUT_CAP) : s);

/**
 * Codepoints decoded by `decodeEscapes` below: only the characters that give
 * structural regexes (`URL_LIKE`, `URL_AUTHORITY`, `OPAQUE_SCHEME`,
 * `ATTR_SELECTOR`, `SELECTOR_ID`, `ID_LIKE`) something to recognize. Nothing
 * else is decoded — this is not a general entity/escape decoder.
 */
const ESCAPED_CODEPOINTS: ReadonlyMap<number, string> = new Map([
  [0x3a, ':'],
  [0x2f, '/'],
  [0x2e, '.'],
  [0x40, '@'],
]);
const HTML_OR_JS_ESCAPE = /&#(\d+);|&#x([0-9A-Fa-f]+);|\\u00([0-9A-Fa-f]{2})|\\x([0-9A-Fa-f]{2})/gi;

/**
 * Decode HTML numeric character references (`&#58;`, `&#x3a;`) and JS-style
 * `:` / `\x3a` escapes for `:`, `/`, `.` and `@` — the characters that
 * make a URL or Matrix id recognizable. An escape for any other codepoint is
 * left untouched.
 */
const decodeEscapes = (s: string): string =>
  s.replace(HTML_OR_JS_ESCAPE, (m, dec, hex, uEsc, xEsc) => {
    const codepoint = dec !== undefined ? Number(dec) : parseInt(hex ?? uEsc ?? xEsc, 16);
    return ESCAPED_CODEPOINTS.get(codepoint) ?? m;
  });

const MAX_DECODE_ITERATIONS = 3;

/**
 * Percent-decode (and decode the escapes `decodeEscapes` covers) to a fixed
 * point, so nested encoding (`%2532F` etc.) cannot smuggle a scheme, host or
 * attribute syntax past regexes that only look for the literal characters.
 * Bounded to `MAX_DECODE_ITERATIONS` passes: a real value settles in one or
 * two, and the bound keeps a pathological input from spinning forever without
 * needing its own timing test. `decodeURIComponent` already treats hex digits
 * case-insensitively. Malformed `%` sequences (a lone `%`, a truncated pair)
 * throw; fall back to blanking only the well-formed `%XX` triples so the rest
 * of the string still goes through the checks below rather than aborting.
 */
const percentDecode = (s: string): string => {
  let out = s;
  for (let i = 0; i < MAX_DECODE_ITERATIONS; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(out);
    } catch {
      next = out.replace(/%[0-9A-Fa-f]{2}/g, ' ');
    }
    next = decodeEscapes(next);
    if (next === out) break;
    out = next;
  }
  return out;
};

/**
 * `[attr="value"]`, `[attr='value']`, `[attr=value]` and bare `[attr]`. Chromium
 * builds invoker names from element attributes, so a LoAF invoker can read
 * `IMG[src="blob:https://host/uuid"].onload`. Only the attribute *name* is kept.
 * The unquoted-value branch excludes whitespace (`[^\]\s]*` rather than
 * `[^\]]*`) so it can never compete with the surrounding `\s*` for the same
 * characters — that overlap was the source of the backtracking blowup on an
 * unterminated bracket.
 */
const ATTR_SELECTOR =
  /\[\s*([A-Za-z_][\w:.-]*)\s*(?:[~|^$*]?=\s*(?:"[^"]*"|'[^']*'|[^\]\s]*))?\s*\]/g;
/** Any remaining quoted run, quotes included: an attribute value never survives. */
const QUOTED = /"[^"]*"|'[^']*'|`[^`]*`/g;
/**
 * `scheme://rest` collapses to the scheme name, like `safeScriptRef` does. No
 * leading `\b`: a percent-decoded value can leave the scheme glued to an
 * arbitrary prefix (`handler_https://evil.example.com/...`), and since the
 * match requires the literal `://` immediately after the captured scheme
 * letters, matching it wherever it occurs — boundary or not — cannot fire on
 * ordinary identifiers.
 */
const URL_AUTHORITY = /([a-z][a-z0-9+.-]*):\/\/[^\s'"`)\]]*/gi;
/** Opaque and fetchable schemes collapse to the scheme name. Same no-`\b` reasoning as `URL_AUTHORITY`. */
const OPAQUE_SCHEME =
  /(data|blob|javascript|filesystem|file|about|https?|wss?|ftp|chrome-extension|moz-extension|resource)\s*:[^\s'"`)\]]*/gi;
/** Everything outside this set is dropped: no quotes, spaces, `?`, `&` or `%`. `@` is not
 *  whitelisted: it is exactly the character that makes a Matrix user id or an email-shaped
 *  string readable, and nothing legitimate here needs it. */
const UNSAFE_CHARS = /[^A-Za-z0-9_.:#/$<>[\]-]/g;

/** Fixed stand-in for anything collapsed by `ID_LIKE`, an IP literal or a long token below. */
const ID_PLACEHOLDER = '<id>';

/**
 * A Matrix identifier: `!room:server`, `@user:server`, `#alias:server`,
 * `+group:server`. `UNSAFE_CHARS` alone does not touch these because `@`, `:`
 * and `.` are all otherwise-legitimate characters (email-shaped strings,
 * `TimerHandler:setTimeout`, `Window.foo`) — a leading sigil followed by a
 * `:`-delimited server name is specific enough to collapse outright. Case
 * folding (`i`) is not load-bearing today (nothing in the pattern is a letter
 * literal) but is kept so a future tweak here does not silently regain a
 * case-sensitivity bug like the one `HOSTNAME` had.
 */
const ID_LIKE = /[!@#$+][^\s:]+:[^\s]+/gi;

/**
 * There is deliberately no bare-hostname rule. A bare hostname like
 * `matrix.example.org` is structurally identical to a dotted property-access
 * chain like `window.matrixcs.crypto` or `foo.bar.baz` — nothing distinguishes
 * them by shape, and per the threat model above a hostname can only actually
 * reach this text inside a URL or attribute value, both of which are already
 * collapsed structurally (`URL_AUTHORITY`, `OPAQUE_SCHEME`, `ATTR_SELECTOR`)
 * before this ever runs. Guessing at "looks like a domain" cost more in
 * over-collapsed identifiers (`window.matrixcs.crypto`) than it ever
 * prevented, and still missed plenty (`MATRIX.EXAMPLE.ORG`).
 */

/** IPv4 literal: four dot-separated 1-3 digit groups. */
const IPV4_LITERAL = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
/**
 * IPv6-ish literal: two or more `hex:` groups followed by trailing hex/colons.
 * Requires at least two colon-delimited groups so a single `word:word` pair
 * (`TimerHandler:setTimeout`, `foo:bar`) can never match — those also fail on
 * shape alone since neither side is hex-only.
 */
const IPV6_LITERAL = /(?:[0-9A-Fa-f]{1,4}:){2,}[0-9A-Fa-f:]+/g;

/**
 * Two independent thresholds for opaque tokens (hashes, ids, access tokens),
 * replacing the old single 16-char-plus-digit rule (which both collapsed
 * ordinary names like `useVirtualPaginator2`/`base64ToUint8Array` and missed
 * digit-free secrets):
 *  (a) `LONG_TOKEN_HARD` — a run of 40+ identifier characters collapses
 *      unconditionally. No plausible function or handler name in our bundle
 *      reaches that length, digits or not.
 *  (b) `LONG_TOKEN_SOFT` — a shorter run (24-39 chars, base64-ish alphabet
 *      including `+`, `/`, `=`) collapses only when it contains 2+ digits.
 * Ordinary identifiers (`requestAnimationFrame`, `onreadystatechange`,
 * `sha256Digest`, `ipv6Format`) are either too short for both rules or
 * digit-free, so they survive; a 24+ char, digit-bearing token collapses.
 */
const LONG_TOKEN_HARD = /[A-Za-z0-9_-]{40,}/g;
const LONG_TOKEN_SOFT = /[A-Za-z0-9+/=_-]{24,}/g;
const countDigits = (s: string): number => (s.match(/\d/g) ?? []).length;

/** Collapse Matrix ids, IP literals and long opaque tokens to a fixed placeholder. */
const collapseIdentifiers = (s: string): string =>
  s
    .replace(ID_LIKE, ID_PLACEHOLDER)
    .replace(IPV4_LITERAL, ID_PLACEHOLDER)
    .replace(IPV6_LITERAL, ID_PLACEHOLDER)
    .replace(LONG_TOKEN_HARD, ID_PLACEHOLDER)
    .replace(LONG_TOKEN_SOFT, (m) => (countDigits(m) >= 2 ? ID_PLACEHOLDER : m));

/**
 * `TAG#id.class.class...last` (Chromium's shape for an element-targeted
 * invoker, e.g. `DIV#!room:server.foo.onclick`): the id value and every class
 * but the last dot-segment carry page state and are dropped; the final
 * segment (the event/handler name, e.g. `onclick`) survives. Anchored to a
 * leading `TAG#` so it cannot fire on an unrelated `#` (a URL fragment is
 * already gone by the time this runs; see call order in `safeLoafText`).
 */
const SELECTOR_ID = /\b([A-Za-z][\w-]*)#[^\s.#\]"'`)]*((?:\.[^\s.#\]"'`)]+)*)/g;
const collapseSelectorId = (s: string): string =>
  s.replace(SELECTOR_ID, (_m, tag: string, chain: string) => {
    if (!chain) return `${tag}#`;
    const segments = chain.split('.').filter(Boolean);
    return `${tag}#.${segments[segments.length - 1]}`;
  });

/**
 * Last line of defense for any string taken from a LoAF entry: drop quoted
 * runs, make `://` unrepresentable and keep only identifier-ish characters.
 */
const scrubText = (s: string): string =>
  s.replace(QUOTED, '').replace(/:\/+/g, ':').replace(UNSAFE_CHARS, '');

const stripQueryAndHash = (url: string): string => url.split(/[?#]/, 1)[0];

/**
 * Reduce a script URL to something that cannot carry state: no query, no
 * fragment (the app uses a hash router, so the document URL holds the room id),
 * no host, no path. Only http(s)/file URLs keep their basename; every other
 * scheme collapses to its scheme name (`data`, `blob`, ...). The document URL
 * itself, an empty basename and an empty input all become `inline`.
 */
export const safeScriptRef = (url: string | undefined, docUrl?: string): string => {
  if (!url) return 'inline';
  const decodedUrl = percentDecode(clipRaw(url));
  const decodedDoc = docUrl ? percentDecode(clipRaw(docUrl)) : undefined;
  const clean = stripQueryAndHash(decodedUrl);
  if (decodedDoc && clean === stripQueryAndHash(decodedDoc)) return 'inline';
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(clean)?.[1]?.toLowerCase();
  if (scheme && scheme !== 'http' && scheme !== 'https' && scheme !== 'file') return scheme;
  const idx = clean.lastIndexOf('/');
  const base = idx >= 0 ? clean.slice(idx + 1) : clean;
  return scrubText(base) || 'inline';
};

/**
 * Collapse a value that is *itself* a URL down to just its scheme (or
 * `inline` when it matches `docUrl`). Deliberately not `safeScriptRef`:
 * `safeScriptRef` keeps an http(s)/file basename because a real `sourceURL`
 * legitimately names one of our own bundle files, but nothing in a free-text
 * field (`invoker`, `sourceFunctionName`) legitimately needs a fetchable
 * path — if one of those fields is itself URL-shaped it is either the
 * document URL or untrusted content, so even an http(s) URL loses its path
 * here (this is what fixes the double-encoded
 * `https%253A%252F%252Fevil.example.com%252Fsecrettoken` case: the whole
 * thing collapses to `https`, not just its host).
 */
const collapseUrlValue = (url: string, docUrl?: string): string => {
  const decodedDoc = docUrl ? percentDecode(clipRaw(docUrl)) : undefined;
  const clean = stripQueryAndHash(url);
  if (decodedDoc && clean === stripQueryAndHash(decodedDoc)) return 'inline';
  return /^([a-z][a-z0-9+.-]*):/i.exec(clean)?.[1]?.toLowerCase() ?? 'inline';
};

/**
 * Reduce any free-text LoAF field (`sourceFunctionName`, `invoker`,
 * `invokerType`) to something that cannot carry state. The raw value is
 * clipped, then percent/entity-decoded to a fixed point before anything else
 * runs, so a `%2F%2F`-style or double-encoded URL or attribute cannot dodge
 * the checks below by hiding its `://` or `=`. A field that is (now) a URL
 * collapses to just its scheme via `collapseUrlValue`; otherwise, in order:
 * CSS-selector attribute values are replaced by their attribute name
 * (`IMG[src="blob:…"].onload` becomes `IMG[src].onload`), embedded URLs
 * collapse to their scheme, an element-targeted invoker's id/class chain
 * collapses to just its last segment (`DIV#id.class.onclick` becomes
 * `DIV#.onclick`), and any remaining Matrix id, IP literal or long opaque
 * token collapses to a fixed placeholder. The tag name, attribute name,
 * event/handler name and ordinary function name — including a dotted access
 * chain like `window.matrixcs.crypto` — survive.
 */
export const safeLoafText = (value: string | undefined, docUrl?: string): string => {
  if (!value) return '';
  const decoded = percentDecode(clipRaw(value));
  if (URL_LIKE.test(decoded)) return collapseUrlValue(decoded, docUrl);
  return clip(
    scrubText(
      collapseIdentifiers(
        collapseSelectorId(
          decoded
            .replace(ATTR_SELECTOR, '[$1]')
            .replace(URL_AUTHORITY, '$1')
            .replace(OPAQUE_SCHEME, '$1')
        )
      )
    )
  );
};

/**
 * One attribution string for a LoAF script entry: `file#function:ms`. When the
 * function name is missing the invoker type and the invoker stand in. Every
 * free-text part goes through `safeLoafText`, so no URL, quoted attribute value
 * or other page state can reach the attribution.
 */
export const formatLoafScript = (s: LoafScript, docUrl?: string): string => {
  const file = safeScriptRef(s.sourceURL, docUrl);
  let fn = safeLoafText(s.sourceFunctionName, docUrl);
  if (!fn) {
    const type = safeLoafText(s.invokerType, docUrl);
    const invoker = safeLoafText(s.invoker, docUrl);
    fn = [type, invoker].filter(Boolean).join('/') || '?';
  }
  return clip(`${file}#${fn}:${Math.round(s.duration)}`);
};

export const attributeLoaf = (entry: LoafEntry, docUrl?: string): string[] => {
  const scripts = [...(entry.scripts ?? [])].sort((a, b) => b.duration - a.duration).slice(0, 4);
  const attr = scripts.map((s) => formatLoafScript(s, docUrl));
  // Rendering share of the frame (style/layout/paint on the main thread).
  const end = entry.startTime + entry.duration;
  if (typeof entry.renderStart === 'number' && entry.renderStart > 0) {
    attr.push(`render:${Math.round(end - entry.renderStart)}`);
  }
  if (typeof entry.styleAndLayoutStart === 'number' && entry.styleAndLayoutStart > 0) {
    attr.push(`layout:${Math.round(end - entry.styleAndLayoutStart)}`);
  }
  return attr;
};

let observersInstalled = false;

const installObservers = (): void => {
  if (!enabled || observersInstalled || !hasWindow || typeof PerformanceObserver === 'undefined') {
    return;
  }
  observersInstalled = true;
  const supported: readonly string[] = PerformanceObserver.supportedEntryTypes ?? [];

  if (supported.includes('long-animation-frame')) {
    const po = new PerformanceObserver((list) => {
      list.getEntries().forEach((e) => {
        if (e.duration < LOAF_THRESHOLD_MS) return;
        const entry = e as LoafEntry;
        push({
          kind: 'loaf',
          dur: entry.duration,
          block: entry.blockingDuration,
          attr: attributeLoaf(entry, window.location.href),
          t: entry.startTime,
        });
      });
    });
    po.observe({ type: 'long-animation-frame', buffered: true });
  } else if (supported.includes('longtask')) {
    const po = new PerformanceObserver((list) => {
      list.getEntries().forEach((e) => {
        push({ kind: 'longtask', dur: e.duration, t: e.startTime });
      });
    });
    po.observe({ type: 'longtask', buffered: true });
  }

  if (supported.includes('event')) {
    const po = new PerformanceObserver((list) => {
      list.getEntries().forEach((e) => {
        if (e.duration < EVENT_THRESHOLD_MS) return;
        // Split the input latency: queueing before handlers, handler time, and
        // the wait until the next paint (rendering / compositor).
        const et = e as PerformanceEntry & { processingStart?: number; processingEnd?: number };
        const delay = (et.processingStart ?? e.startTime) - e.startTime;
        const proc =
          (et.processingEnd ?? et.processingStart ?? e.startTime) -
          (et.processingStart ?? e.startTime);
        const present = e.startTime + e.duration - (et.processingEnd ?? e.startTime);
        push({
          kind: 'event',
          name: e.name,
          dur: e.duration,
          t: e.startTime,
          attr: [
            `delay:${Math.round(delay)}`,
            `proc:${Math.round(proc)}`,
            `present:${Math.round(present)}`,
          ],
        });
      });
    });
    po.observe({ type: 'event', buffered: true, durationThreshold: 16 } as PerformanceObserverInit);
  }

  const mem = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  if (mem) {
    window.setInterval(() => {
      push({ kind: 'heap', dur: mem.usedJSHeapSize });
    }, 30000);
  }
};

const summarize = () => {
  const frames = ring.filter((r) => r.kind === 'loaf' || r.kind === 'longtask');
  const byAttr = new Map<string, { n: number; ms: number }>();
  const byIndexer = new Map<string, { n: number; ms: number }>();
  const byRoom = new Map<string, { n: number; ms: number }>();
  const bump = (m: Map<string, { n: number; ms: number }>, k: string, ms: number) => {
    const cur = m.get(k) ?? { n: 0, ms: 0 };
    cur.n += 1;
    cur.ms += ms;
    m.set(k, cur);
  };
  frames.forEach((f) => {
    const top = f.attr?.[0]?.replace(/:\d+$/, '') ?? '(no attribution)';
    bump(byAttr, top, f.dur);
    bump(byIndexer, f.ctx.indexer ?? 'unknown', f.dur);
    bump(byRoom, f.ctx.room ?? '(none)', f.dur);
  });
  const sortMap = (m: Map<string, { n: number; ms: number }>) =>
    [...m.entries()]
      .sort((a, b) => b[1].ms - a[1].ms)
      .map(([k, v]) => ({ key: k, count: v.n, totalMs: Math.round(v.ms) }));
  const measures = new Map<string, number[]>();
  ring
    .filter((r) => r.kind === 'measure')
    .forEach((r) => {
      const arr = measures.get(r.name ?? '') ?? [];
      arr.push(r.dur);
      measures.set(r.name ?? '', arr);
    });
  const pct = (arr: number[], p: number) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
  };
  return {
    records: ring.length,
    sessions: ring.filter((r) => r.kind === 'session').length,
    persisted: persistedCount,
    longFrames: frames.length,
    longFrameMs: Math.round(frames.reduce((a, f) => a + f.dur, 0)),
    worstFrameMs: Math.round(Math.max(0, ...frames.map((f) => f.dur))),
    slowInputEvents: ring.filter((r) => r.kind === 'event').length,
    byAttribution: sortMap(byAttr).slice(0, 15),
    byIndexerState: sortMap(byIndexer),
    byRoom: sortMap(byRoom).slice(0, 10),
    measures: [...measures.entries()].map(([name, arr]) => ({
      name,
      count: arr.length,
      p50: Math.round(pct(arr, 50)),
      p90: Math.round(pct(arr, 90)),
      max: Math.round(Math.max(...arr)),
    })),
  };
};

export const perfInstall = (): void => {
  if (!enabled || !hasWindow) return;
  installPersistence();
  installObservers();
  (window as Window & { __diracPerf?: unknown }).__diracPerf = {
    /** `salted` is true only when every session in the buffer hashed its room ids. */
    dump: () =>
      JSON.stringify({
        salted: allSalted(ring) && !rawIds,
        generatedAt: Date.now(),
        records: ring,
      }),
    records: () => ring,
    summary: summarize,
    clear: () => {
      ring.length = 0;
      dirty = false;
      removeLog();
    },
    /** Number of records restored from localStorage when the probe installed. */
    persisted: () => persistedCount,
    /** Force a write now (normally scheduled; see installPersistence). */
    flush: () => persistNow(true),
    context: () => ({ ...ctx }),
    mark: perfMark,
    measure: perfMeasure,
    /** Dev/preview server only: POSTs the dump to perf/dumps/ via the Vite plugin. */
    save: async (label = 'dump') => {
      const body = JSON.stringify({
        salted: allSalted(ring) && !rawIds,
        generatedAt: Date.now(),
        summary: summarize(),
        records: ring,
      });
      const res = await fetch(`/__perf/dump?label=${encodeURIComponent(label)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      return res.ok ? res.json() : { error: res.status };
    },
  };
};
