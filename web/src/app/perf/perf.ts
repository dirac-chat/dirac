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
/** matrix-js-sdk `SyncState` values; anything else is dropped. */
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

export const perfMark = (name: string): void => {
  if (!enabled) return;
  marks.set(name, now());
};

/**
 * Record a measure from a previous mark. When `afterPaint` is set the end time
 * is taken after two animation frames, approximating the next paint.
 */
export const perfMeasure = (name: string, startMark: string, afterPaint = false): void => {
  if (!enabled) return;
  const start = marks.get(startMark);
  if (start === undefined) return;
  marks.delete(startMark);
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

export const perfHasMark = (name: string): boolean => marks.has(name);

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
  const clean = stripQueryAndHash(url);
  if (docUrl && clean === stripQueryAndHash(docUrl)) return 'inline';
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(clean)?.[1]?.toLowerCase();
  if (scheme && scheme !== 'http' && scheme !== 'https' && scheme !== 'file') return scheme;
  const idx = clean.lastIndexOf('/');
  const base = idx >= 0 ? clean.slice(idx + 1) : clean;
  return base || 'inline';
};

/**
 * One attribution string for a LoAF script entry: `file#function:ms`. When the
 * function name is missing the invoker type and the invoker stand in; an
 * invoker that is a URL goes through `safeScriptRef` like the source URL does.
 */
export const formatLoafScript = (s: LoafScript, docUrl?: string): string => {
  const file = safeScriptRef(s.sourceURL, docUrl);
  let fn = s.sourceFunctionName;
  if (!fn) {
    let invoker = s.invoker ?? '';
    if (URL_LIKE.test(invoker)) invoker = safeScriptRef(invoker, docUrl);
    fn = [s.invokerType, invoker].filter(Boolean).join('/') || '?';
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
