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
 * Console API when enabled: `window.__diracPerf` with `dump()`, `summary()`,
 * `clear()`, `mark()`, `measure()`.
 */

export type PerfKind =
  | 'loaf' // long animation frame (Chromium 123+)
  | 'longtask' // fallback
  | 'event' // Event Timing API entry over threshold
  | 'measure' // named user-timing measure
  | 'commit' // React Profiler commit
  | 'heap'; // periodic heap sample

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
  /** ms since navigation start */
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

const RING_SIZE = 6000;
const LOAF_THRESHOLD_MS = 50;
const EVENT_THRESHOLD_MS = 48;
const COMMIT_THRESHOLD_MS = 4;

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
      window.localStorage.setItem('dirac_perf', '1');
    } catch {
      // ignore
    }
  }
  enabled = readFlag('dirac_perf');
}

export const perfEnabled = (): boolean => enabled;

const rawIds = readFlag('dirac_perf_raw_ids');

let salt = '';
if (enabled) {
  try {
    salt = window.sessionStorage.getItem('dirac_perf_salt') ?? '';
    if (!salt) {
      salt = Math.random().toString(36).slice(2);
      window.sessionStorage.setItem('dirac_perf_salt', salt);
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

const ring: PerfRecord[] = [];
const ctx: PerfContext = {};
const marks = new Map<string, number>();

const now = (): number => (hasWindow ? performance.now() : 0);

const classifyFocus = (): PerfContext['focus'] => {
  if (!hasWindow) return undefined;
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body) return 'other';
  if (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return 'composer';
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
  if (rec.name) record.name = rec.name;
  if (rec.block !== undefined) record.block = Math.round(rec.block);
  if (rec.attr && rec.attr.length) record.attr = rec.attr;
  ring.push(record);
  if (ring.length > RING_SIZE) ring.splice(0, ring.length - RING_SIZE);
};

export const perfSetContext = <K extends keyof PerfContext>(key: K, value: PerfContext[K]): void => {
  if (!enabled) return;
  if (key === 'room' && typeof value === 'string') {
    ctx.room = hashId(value);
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

type LoafScript = {
  duration: number;
  sourceURL?: string;
  sourceFunctionName?: string;
  invoker?: string;
  invokerType?: string;
};
type LoafEntry = PerformanceEntry & {
  blockingDuration?: number;
  renderStart?: number;
  styleAndLayoutStart?: number;
  scripts?: LoafScript[];
};

const shortUrl = (url: string | undefined): string => {
  if (!url) return '';
  const clean = url.split('?')[0];
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
};

const attributeLoaf = (entry: LoafEntry): string[] => {
  const scripts = [...(entry.scripts ?? [])].sort((a, b) => b.duration - a.duration).slice(0, 4);
  const attr = scripts.map((s) => {
    const fn = s.sourceFunctionName || s.invoker || s.invokerType || '?';
    return `${shortUrl(s.sourceURL)}#${fn}:${Math.round(s.duration)}`;
  });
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
          attr: attributeLoaf(entry),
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
        const proc = (et.processingEnd ?? et.processingStart ?? e.startTime) - (et.processingStart ?? e.startTime);
        const present = e.startTime + e.duration - (et.processingEnd ?? e.startTime);
        push({
          kind: 'event',
          name: e.name,
          dur: e.duration,
          t: e.startTime,
          attr: [`delay:${Math.round(delay)}`, `proc:${Math.round(proc)}`, `present:${Math.round(present)}`],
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
  installObservers();
  (window as Window & { __diracPerf?: unknown }).__diracPerf = {
    dump: () => JSON.stringify({ salted: !rawIds, generatedAt: Date.now(), records: ring }),
    records: () => ring,
    summary: summarize,
    clear: () => {
      ring.length = 0;
    },
    context: () => ({ ...ctx }),
    mark: perfMark,
    measure: perfMeasure,
    /** Dev/preview server only: POSTs the dump to perf/dumps/ via the Vite plugin. */
    save: async (label = 'dump') => {
      const body = JSON.stringify({
        salted: !rawIds,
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
