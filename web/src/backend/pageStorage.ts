import { invoke } from '@tauri-apps/api/core';

/**
 * The desktop app keeps what the page keeps between starts (`localStorage`:
 * settings, drafts, the texts a room shows while it loads) with the rest of
 * its data, encrypted as that is (`page_storage.rs` in `backend/core`),
 * instead of in the webview's own storage, which is a file in the clear.
 *
 * Before the app's modules run, `installPageStorage` loads it and puts it in
 * the place of `window.localStorage`; every change goes to the backend as it
 * is made. What the webview kept before moves over once, and the webview
 * then keeps only what the first paint needs for its theme (`index.html`).
 * In a browser and on Android nothing changes.
 */

const PLUGIN = 'plugin:dirac-host-tauri';

/** An item set, or removed when its value is null. */
export type Change = [string, string | null];
export type WriteChanges = (clear: boolean, changes: Change[]) => Promise<void>;

/** The settings the first paint reads from the webview's storage for its theme. */
const THEME_KEY = 'settings';
const THEME_FIELDS = ['useSystemTheme', 'darkThemeId', 'lightThemeId', 'themeId'];

/** Only what `index.html` needs of the settings to paint the theme. */
export const themeOnly = (settings: string): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(settings);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const kept: Record<string, unknown> = {};
    THEME_FIELDS.forEach((field) => {
      if (field in parsed) kept[field] = (parsed as Record<string, unknown>)[field];
    });
    return JSON.stringify(kept);
  } catch {
    return undefined;
  }
};

/** How long after a write failed it is tried again, if no change comes first. */
export const RETRY_MS = 5_000;

/**
 * A `Storage` over items in memory that hands every change to `write`, in
 * order, a batch per turn of the event loop. A batch that fails is not
 * dropped: it goes again ahead of the next one, or on its own after
 * `RETRY_MS`, and `onWritten` hears of the failure, and of the next write
 * that succeeds.
 */
export class BackendStorage {
  private items: Map<string, string>;

  private pending: Change[] = [];

  private clearPending = false;

  private writing: Promise<void> = Promise.resolve();

  private scheduled = false;

  /** A batch whose write failed, to go ahead of the next. */
  private failed: { clear: boolean; changes: Change[] } | undefined;

  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    items: Iterable<[string, string]>,
    private write: WriteChanges,
    private onSet?: (key: string, value: string | null) => void,
    private onWritten?: (error: unknown) => void
  ) {
    this.items = new Map(items);
  }

  get length(): number {
    return this.items.size;
  }

  key(index: number): string | null {
    return Array.from(this.items.keys())[index] ?? null;
  }

  getItem(key: string): string | null {
    return this.items.get(String(key)) ?? null;
  }

  setItem(key: string, value: string): void {
    const k = String(key);
    const v = String(value);
    this.items.set(k, v);
    this.queue([k, v]);
  }

  removeItem(key: string): void {
    const k = String(key);
    if (!this.items.delete(k)) return;
    this.queue([k, null]);
  }

  clear(): void {
    this.items.clear();
    this.pending = [];
    this.clearPending = true;
    this.schedule();
    this.onSet?.(THEME_KEY, null);
  }

  /**
   * Resolves once every change made so far is written. A batch whose write
   * failed goes again now, not after `RETRY_MS`: the window may be closing.
   */
  flush(): Promise<void> {
    if (this.failed) this.scheduled = true;
    if (this.scheduled) this.send();
    return this.writing;
  }

  /** The item keys, for `Object.keys(localStorage)`. */
  keys(): string[] {
    return Array.from(this.items.keys());
  }

  private queue(change: Change): void {
    this.pending.push(change);
    this.schedule();
    this.onSet?.(change[0], change[1]);
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => this.send());
  }

  private send(): void {
    if (!this.scheduled) return;
    this.scheduled = false;
    const clear = this.clearPending;
    const changes = this.pending;
    this.clearPending = false;
    this.pending = [];
    if (!clear && changes.length === 0 && !this.failed) return;
    this.writing = this.writing.then(async () => {
      // What failed before goes first, in its order; after a clear it is not needed.
      const before = this.failed;
      this.failed = undefined;
      const batch = {
        clear: clear || (before?.clear ?? false),
        changes: clear ? changes : [...(before?.changes ?? []), ...changes],
      };
      try {
        await this.write(batch.clear, batch.changes);
        this.onWritten?.(undefined);
      } catch (error) {
        this.failed = batch;
        this.onWritten?.(error);
        if (this.retryTimer === undefined) {
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            if (this.failed) this.schedule();
          }, RETRY_MS);
        }
      }
    });
  }
}

const STORAGE_METHODS = new Set(['length', 'key', 'getItem', 'setItem', 'removeItem', 'clear']);

/**
 * `storage` as `localStorage` behaves: items also read, written, listed and
 * deleted as properties.
 */
export const asStorage = (storage: BackendStorage): Storage =>
  new Proxy(storage, {
    get(target, prop) {
      if (typeof prop === 'symbol' || STORAGE_METHODS.has(prop) || prop === 'flush') {
        // The storage itself is `this`, not the proxy, whose properties are items.
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return target.getItem(prop) ?? undefined;
    },
    set(target, prop, value) {
      if (typeof prop === 'symbol') return false;
      target.setItem(prop, String(value));
      return true;
    },
    deleteProperty(target, prop) {
      if (typeof prop === 'symbol') return false;
      target.removeItem(prop);
      return true;
    },
    has(target, prop) {
      if (typeof prop === 'symbol') return false;
      return STORAGE_METHODS.has(prop) || target.getItem(prop) !== null;
    },
    ownKeys(target) {
      return target.keys();
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === 'symbol') return undefined;
      const value = target.getItem(prop);
      if (value === null) return undefined;
      return { value, writable: true, enumerable: true, configurable: true };
    },
  }) as unknown as Storage;

/** The webview's own storage, or undefined where touching it throws. */
const webviewStorage = (): Storage | undefined => {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
};

/**
 * Element Call's own items. Its page shares the app's origin and reads the
 * webview's storage directly, so they never move to the backend: the
 * call's settings (its devices), and what its own Matrix client keeps.
 */
export const isCallItem = (key: string): boolean =>
  /^(matrix-setting-|mxjssdk_|mx_pending_events_|loglevel)/.test(key);

/**
 * The call's items that outlive a call: its settings, which hold device IDs
 * and nothing of the account. What its Matrix client keeps (events not yet
 * sent, named by room, and filters named by user) is of no use once the
 * call has ended, and goes at the app's start.
 */
const isCallSetting = (key: string): boolean => /^(matrix-setting-|loglevel)/.test(key);

/**
 * Moves what `from` (the webview's storage) holds and `items` does not into
 * `items`, but for Element Call's own items, and answers the changes that
 * makes.
 */
export const takeOver = (from: Storage, items: Map<string, string>): Change[] => {
  const moved: Change[] = [];
  for (let i = 0; i < from.length; i += 1) {
    const key = from.key(i);
    if (key !== null && !items.has(key) && !isCallItem(key)) {
      const value = from.getItem(key);
      if (value !== null) {
        items.set(key, value);
        moved.push([key, value]);
      }
    }
  }
  return moved;
};

/** Leaves in `webview` only what the first paint needs, and Element Call's items. */
export const keepThemeOnly = (
  webview: Storage,
  settings: string | null | undefined,
  atStart = false
): void => {
  // A call may run while the settings change: its client's items stay
  // until the next start.
  const keep = atStart ? isCallSetting : isCallItem;
  const drop: string[] = [];
  for (let i = 0; i < webview.length; i += 1) {
    const key = webview.key(i);
    if (key !== null && !keep(key)) drop.push(key);
  }
  drop.forEach((key) => webview.removeItem(key));
  const theme = settings ? themeOnly(settings) : undefined;
  if (theme) webview.setItem(THEME_KEY, theme);
};

/** Why the page's storage could not be loaded at the start, if it could not. */
let loadProblem: string | undefined;

/**
 * The webview's own databases that the page must not keep while the backend
 * keeps its storage: they are files in the clear. The saved pictures of
 * people and rooms (`avatar-media-store.ts`) and of emoji and stickers
 * (`pack-media-store.ts`) stay in memory instead, beside the backend's media
 * store, and what earlier versions saved there goes.
 */
export const WEBVIEW_DATABASES_LEFT = ['dirac-avatar-media', 'dirac-pack-media'];

let keptByBackend = false;

/**
 * Whether the desktop app keeps what the page keeps, encrypted as the rest
 * of its data is: the page then writes nothing to the webview's own
 * databases (`WEBVIEW_DATABASES_LEFT`).
 */
export const pageKeptByBackend = (): boolean => keptByBackend;

const leaveWebviewDatabases = (): void => {
  keptByBackend = true;
  WEBVIEW_DATABASES_LEFT.forEach((name) => {
    try {
      indexedDB.deleteDatabase(name);
    } catch {
      // Nothing was kept there, or nothing can be: either way nothing is.
    }
  });
};

/**
 * Why the page's storage could not be loaded at this start: the page then
 * runs on a storage that keeps nothing, and the start must say so rather
 * than go on as if nothing were kept (`state/backend.ts`).
 */
export const pageStorageProblem = (): string | undefined => loadProblem;

let writeProblem: string | undefined;
const writeListeners = new Set<() => void>();

const setWriteProblem = (error: unknown): void => {
  const next = error === undefined ? undefined : String(error);
  if (next === writeProblem) return;
  writeProblem = next;
  if (next !== undefined) {
    // eslint-disable-next-line no-console
    console.warn('Dirac could not keep what the page saved', error);
  }
  writeListeners.forEach((listener) => listener());
};

/** Why the last write of the page's storage failed, until one succeeds. */
export const pageStorageWriteProblem = (): string | undefined => writeProblem;

/** Hears when the write problem comes or goes. */
export const onPageStorageWriteProblem = (listener: () => void): (() => void) => {
  writeListeners.add(listener);
  return () => {
    writeListeners.delete(listener);
  };
};

const install = (storage: Storage): void => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    enumerable: true,
    get: () => storage,
  });
};

/**
 * Puts the page's storage kept by the desktop app in the place of
 * `localStorage`, before anything reads it. When it cannot be loaded, the
 * page runs on an empty storage that keeps nothing, the webview's is left
 * as it is, and the start fails saying why (`pageStorageProblem`): trying
 * again starts the page anew.
 */
let installed: BackendStorage | undefined;

/**
 * Sends what the page wrote and the backend does not have yet, for an end
 * of the app the page does not see coming (an installer). Resolves when it
 * is written, or at once when the page keeps its storage itself.
 */
export const flushPageStorage = async (): Promise<void> => {
  await installed?.flush();
};

export const installPageStorage = async (): Promise<void> => {
  // As `nativeHostAvailable` tells, without loading the transport first.
  const native = !!(window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  if (!native || /android/i.test(navigator.userAgent)) return;
  const webview = webviewStorage();
  let loaded: Array<[string, string]> | null;
  try {
    loaded = await invoke<Array<[string, string]> | null>(`${PLUGIN}|page_storage_load`);
  } catch (error) {
    loadProblem = error instanceof Error ? error.message : String(error);
    install(asStorage(new BackendStorage([], async () => undefined)));
    leaveWebviewDatabases();
    return;
  }
  if (loaded === null) return;
  leaveWebviewDatabases();
  const write: WriteChanges = (clear, changes) =>
    invoke<void>(`${PLUGIN}|page_storage_write`, { clear, changes });
  const items = new Map(loaded);
  if (webview) {
    const moved = takeOver(webview, items);
    if (moved.length > 0) {
      try {
        await write(false, moved);
      } catch (error) {
        // The webview keeps them still; a later start moves them.
        loadProblem = error instanceof Error ? error.message : String(error);
        install(asStorage(new BackendStorage([], async () => undefined)));
        return;
      }
    }
    keepThemeOnly(webview, items.get(THEME_KEY), true);
  }
  const storage = new BackendStorage(
    items,
    write,
    (key, value) => {
      if (key !== THEME_KEY || !webview) return;
      try {
        keepThemeOnly(webview, value);
      } catch {
        // The theme of the first paint only.
      }
    },
    setWriteProblem
  );
  install(asStorage(storage));
  installed = storage;
  // A change made just before the window closes still goes out.
  window.addEventListener('pagehide', () => {
    storage.flush().catch(() => undefined);
  });
};
