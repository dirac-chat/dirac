/**
 * What the tab saw of its media, its connection and its reads, kept in memory so that
 * Settings > Developer Tools can copy it ("Copy Diagnostics") when something
 * went wrong: no console script, no reload that would lose it.
 *
 * Nothing here holds message text, tokens, file names or addresses: media
 * are counted by kind and cause only, and an account, room or user ID is kept
 * as a keyed hash (`pseudonym`) whose key is made for this tab and never
 * leaves it, so that two entries of one account match within a report and
 * nothing in it can be traced back to the ID.
 */

import type { SyncStall } from '../../backend/protocol.gen';

/** How many entries the ring keeps: the latest win. */
export const DIAGNOSTICS_RING_SIZE = 400;

/** Why a picture could not be shown. */
export type MediaFailureCause =
  | 'network'
  | 'http-401'
  | 'http-403'
  | 'http-404'
  | 'http-429'
  | 'http-4xx'
  | 'http-5xx'
  | 'too-large'
  | 'not-a-picture'
  | 'decrypt'
  | 'undecodable'
  | 'revoked'
  | 'other';

/** Which kind of picture: a message image, a thumbnail, a link preview's... */
export type MediaKind = 'image' | 'thumbnail' | 'preview' | 'pack' | 'avatar' | 'video-thumbnail';

export type DiagnosticsEntry = {
  /** Milliseconds since the tab started. */
  t: number;
  kind: string;
  [field: string]: string | number | boolean | undefined;
};

type Counts = Record<string, number>;

const started = typeof performance !== 'undefined' ? performance.timeOrigin : Date.now();
const since = () => Math.round(Date.now() - started);

const ring: DiagnosticsEntry[] = [];
const media: Record<string, { loaded: number; failed: Counts; broken: Counts; healed: number }> =
  {};
const counters: Counts = {};
let dropped = 0;

const push = (entry: Omit<DiagnosticsEntry, 't'>) => {
  ring.push({ t: since(), ...entry } as DiagnosticsEntry);
  if (ring.length > DIAGNOSTICS_RING_SIZE) {
    ring.splice(0, ring.length - DIAGNOSTICS_RING_SIZE);
    dropped += 1;
  }
};

/** What a room's count says, for a line about reading it. */
export type ReadCount = {
  dot: boolean;
  messages: number;
  notifications: number;
  provisional: boolean;
  markedUnread: boolean;
};

/** How long after a read went through its room is looked at again. */
const READ_LOOK_MS = 3000;

/** What was answered to a read that was refused: never the message's text. */
const refusal = (error: unknown): string => {
  const { code, matrix } = (error ?? {}) as {
    code?: unknown;
    matrix?: { status?: unknown; errcode?: unknown };
  };
  return [code, matrix?.status, matrix?.errcode]
    .filter((part) => typeof part === 'string' || typeof part === 'number')
    .join(' ');
};

const bump = (counts: Counts, key: string) => {
  // eslint-disable-next-line no-param-reassign
  counts[key] = (counts[key] ?? 0) + 1;
};

const mediaOf = (kind: MediaKind) => {
  media[kind] ??= { loaded: 0, failed: {}, broken: {}, healed: 0 };
  return media[kind];
};

// The key of this tab's pseudonyms: random, made once, kept only in memory.
const salt = (() => {
  const bytes = new Uint32Array(2);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else {
    bytes[0] = Math.floor(Math.random() * 2 ** 32);
    bytes[1] = Math.floor(Math.random() * 2 ** 32);
  }
  return `${bytes[0].toString(16)}${bytes[1].toString(16)}`;
})();

/**
 * A stand-in for an ID: the same within this tab, and not the ID. FNV-1a
 * over the tab's random key and the ID, 64 bits as two 32-bit halves.
 */
/* eslint-disable no-bitwise */
export const pseudonym = (id: string): string => {
  let a = 0x811c9dc5;
  let b = 0xcbf29ce4;
  const text = `${salt}\n${id}`;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code ^ (a >>> 7), 0x01000193) >>> 0;
  }
  return `${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`.slice(0, 12);
};
/* eslint-enable no-bitwise */

/** The cause of a failed media load, from what the loader threw. */
export const mediaFailureCause = (error: unknown): MediaFailureCause => {
  if (!error) return 'other';
  const { name } = error as { name?: unknown };
  if (name === 'MediaTooLargeError') return 'too-large';
  if (name === 'NotAPictureError') return 'not-a-picture';
  const { message: said } = error as { message?: unknown };
  const message = String(said ?? error);
  const status = /failed: (\d{3})/.exec(message)?.[1];
  if (status) {
    const code = Number(status);
    if (code === 401) return 'http-401';
    if (code === 403) return 'http-403';
    if (code === 404) return 'http-404';
    if (code === 429) return 'http-429';
    if (code === 413) return 'too-large';
    if (code >= 500) return 'http-5xx';
    if (code >= 400) return 'http-4xx';
  }
  if (name === 'TypeError' || /network|fetch/i.test(message)) return 'network';
  if (/decrypt|hash|mismatch|cipher/i.test(message)) return 'decrypt';
  if (/decode|encoding|image/i.test(message)) return 'undecodable';
  return 'other';
};

/** Whether trying the same load again later may work. */
export const mediaFailureLasting = (cause: MediaFailureCause): boolean =>
  cause === 'http-403' ||
  cause === 'http-404' ||
  cause === 'too-large' ||
  cause === 'not-a-picture' ||
  cause === 'http-4xx';

export const diagnostics = {
  /** A picture's bytes came. */
  mediaLoaded(kind: MediaKind): void {
    mediaOf(kind).loaded += 1;
  },
  /** A picture's bytes could not be had. */
  mediaFailed(kind: MediaKind, cause: MediaFailureCause, attempt?: number): void {
    bump(mediaOf(kind).failed, cause);
    push({ kind: 'media-failed', media: kind, cause, attempt });
  },
  /** An element could not show the picture it was given. */
  imageBroken(kind: MediaKind, cause: MediaFailureCause, attempt?: number): void {
    bump(mediaOf(kind).broken, cause);
    push({ kind: 'image-broken', media: kind, cause, attempt });
  },
  /** A picture that failed shows after all, without the user asking. */
  mediaHealed(kind: MediaKind, attempts: number): void {
    mediaOf(kind).healed += 1;
    push({ kind: 'media-healed', media: kind, attempts });
  },
  /** An account's sync changed state. */
  connection(account: string, sync: string): void {
    push({ kind: 'sync', account: pseudonym(account), sync });
  },
  /**
   * A read of a room: what asked for it (`seen`, the newest message in view,
   * or `asked`, the user's Mark as Read), on what kind of row, how it was
   * answered, and what its count says a moment later. `count` gives the
   * room's count at any time.
   */
  async read(
    by: 'seen' | 'asked',
    roomId: string,
    newest: string | undefined,
    count: () => ReadCount | undefined,
    answer: Promise<unknown>
  ): Promise<void> {
    const room = pseudonym(roomId);
    const at = Date.now();
    const before = count();
    const refused = await answer.then(
      () => undefined,
      (error) => refusal(error) || 'refused'
    );
    const line = { room, by, newest, ms: Date.now() - at, answer: refused ?? 'ok' };
    bump(counters, refused === undefined ? 'read' : 'read-refused');
    push({ kind: 'read', ...line, unreadBefore: before?.dot, provisional: before?.provisional });
    if (refused !== undefined) return;
    setTimeout(() => {
      const after = count();
      if (!after?.dot) return;
      bump(counters, 'read-still-unread');
      push({ kind: 'read-still-unread', room, by, ...after });
    }, READ_LOOK_MS);
  },
  /** An unread room in front of the user is not read, and why. */
  readHeld(roomId: string, why: string, newest: string | undefined): void {
    bump(counters, `read-held-${why}`);
    push({ kind: 'read-held', room: pseudonym(roomId), why, newest });
  },
  /** Anything else worth a line: no IDs or text in `fields`. */
  note(kind: string, fields: Record<string, string | number | boolean | undefined> = {}): void {
    bump(counters, kind);
    push({ kind, ...fields });
  },
};

/**
 * Records each account's sync state as it changes (`all` lists the accounts
 * with their `sync`, `subscribe` hears changes). Returns the stop.
 */
export const watchSyncDiagnostics = (
  all: () => ReadonlyArray<{ account: string; sync?: string }>,
  subscribe: (listener: () => void) => () => void
): (() => void) => {
  const last = new Map<string, string | undefined>();
  const look = () => {
    const seen = new Set<string>();
    all().forEach(({ account, sync }) => {
      seen.add(account);
      if (last.get(account) === sync && last.has(account)) return;
      last.set(account, sync);
      diagnostics.connection(account, sync ?? 'unknown');
    });
    [...last.keys()]
      .filter((account) => !seen.has(account))
      .forEach((account) => {
        last.delete(account);
        diagnostics.connection(account, 'gone');
      });
  };
  look();
  return subscribe(look);
};

/** The build this tab runs. */
const build = () => ({
  version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : undefined,
  builtAt: Number(import.meta.env?.VITE_BUILD_TIME) || undefined,
});

/**
 * The times an account's sync brought nothing, as its backend noted them
 * (fixed values only), under the account's pseudonym.
 */
export const stallsReport = (
  stalls: ReadonlyArray<{ account: string; stalls: readonly SyncStall[] }>
) =>
  stalls.flatMap(({ account, stalls: noted }) =>
    noted.map(({ at, ...stall }) => ({
      account: pseudonym(account),
      at: new Date(at).toISOString(),
      ...stall,
    }))
  );

/**
 * Everything kept, as one object to copy. `lowered` is what the Android app
 * kept of pushes that came at a lower priority than they were sent with
 * (`downgradedPushes` in `androidNotifications`); absent elsewhere.
 */
export const diagnosticsReport = (lowered?: { count: number; times: number[] }) => ({
  dirac: 'diagnostics',
  version: 1,
  build: build(),
  takenAt: new Date().toISOString(),
  tabAgeMs: since(),
  online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
  visible: typeof document !== 'undefined' ? document.visibilityState : undefined,
  serviceWorker:
    typeof navigator !== 'undefined' && navigator.serviceWorker
      ? !!navigator.serviceWorker.controller
      : undefined,
  media: JSON.parse(JSON.stringify(media)) as typeof media,
  counters: { ...counters },
  downgradedPushes: lowered && {
    count: lowered.count,
    times: lowered.times.map((time) => new Date(time).toISOString()),
  },
  ringDropped: dropped,
  entries: ring.map((entry) => ({ ...entry })),
});

/** For tests: forgets everything kept. */
export const resetDiagnostics = (): void => {
  ring.length = 0;
  dropped = 0;
  Object.keys(media).forEach((key) => delete media[key]);
  Object.keys(counters).forEach((key) => delete counters[key]);
};

// What the browser says of the network, the tab and its service worker.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('online', () => diagnostics.note('online'));
  window.addEventListener('offline', () => diagnostics.note('offline'));
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () =>
      diagnostics.note('visibility', { state: document.visibilityState })
    );
    document.addEventListener('freeze', () => diagnostics.note('page-frozen'));
    document.addEventListener('resume', () => diagnostics.note('page-resumed'));
  }
  navigator.serviceWorker?.addEventListener?.('controllerchange', () =>
    diagnostics.note('service-worker-changed')
  );
}
