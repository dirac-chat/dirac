/* eslint-disable no-param-reassign */
import {
  ClientEvent,
  EventStatus,
  MatrixClient,
  MatrixEvent,
  MatrixEventEvent,
  RoomEvent,
} from 'matrix-js-sdk';
import {
  EMOJI_USAGE_PREFIX,
  EMOJI_HISTORY_MAX_AGE,
  EmojiUsageOperation,
  UsageFloor,
  compactEmojiUsage,
  compareUsagePosition,
  extractMessageEmojis,
  readUsageFloor,
  readUsageOperations,
  usageEmoji,
} from './emoji-usage';
import { readEncryptedEmojiUsage, writeEncryptedEmojiUsage } from './emoji-usage-crypto';

type Shard = { operations: EmojiUsageOperation[]; dirty: boolean };
type UsageStore = {
  shards: Map<string, Shard>;
  remote: Map<string, MatrixEvent>;
  remoteVersion: number;
  listeners: Set<() => void>;
  revision: number;
  writer: string;
  chunk: number;
  since: number;
  floor: UsageFloor;
  storagePrefix: string;
  reactions: Map<string, 'reaction' | 'join'>;
  timer?: ReturnType<typeof setTimeout>;
  flushing: boolean;
  reading?: Promise<void>;
  stopped: boolean;
  cleanup?: () => void;
};
const stores = new WeakMap<MatrixClient, UsageStore>();
const storageRead = (key: string): string | null => {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
};
const storageWrite = (key: string, value: string | null) => {
  try {
    if (value === null) globalThis.localStorage?.removeItem(key);
    else globalThis.localStorage?.setItem(key, value);
  } catch {
    /* Learning must never prevent sending. */
  }
};
const storageKeys = (): string[] => {
  try {
    const storage = globalThis.localStorage;
    return Array.from({ length: storage?.length ?? 0 }, (_, i) => storage.key(i)).filter(
      (key): key is string => !!key
    );
  } catch {
    return [];
  }
};
const readJson = (key: string): unknown => {
  try {
    return JSON.parse(storageRead(key) ?? '{}');
  } catch {
    return {};
  }
};
const notify = (store: UsageStore) => {
  store.revision += 1;
  store.listeners.forEach((listener) => listener());
};
const persistShard = (store: UsageStore, type: string, shard: Shard) => {
  storageWrite(
    `${store.storagePrefix}${type}`,
    JSON.stringify({
      operations: shard.operations,
      floor: store.floor,
      dirty: shard.dirty,
    })
  );
};

function compactStore(store: UsageStore) {
  const all: EmojiUsageOperation[] = [];
  const owners = new Map<string, string>();
  // Pick one physical copy, so replicas cannot multiply the storage budget.
  [...store.shards.keys()].sort().forEach((type) => {
    store.shards.get(type)?.operations.forEach((op) => {
      if (!owners.has(op.id)) {
        owners.set(op.id, type);
        all.push(op);
      }
    });
  });
  const compacted = compactEmojiUsage(all, store.floor, Date.now());
  store.floor = compacted.floor;
  storageWrite(`${store.storagePrefix}floor`, JSON.stringify({ floor: store.floor }));
  const keep = new Set(compacted.operations.map((op) => op.id));
  let changed = false;
  store.shards.forEach((shard, type) => {
    const operations = shard.operations.filter(
      (op) => keep.has(op.id) && owners.get(op.id) === type
    );
    if (operations.length === shard.operations.length) return;
    shard.operations = operations;
    shard.dirty = true;
    persistShard(store, type, shard);
    changed = true;
  });
  if (changed) notify(store);
}

const getStore = (mx: MatrixClient): UsageStore => {
  const existing = stores.get(mx);
  if (existing) return existing;
  const storagePrefix = `dirac-emoji-usage:${encodeURIComponent(
    mx.getHomeserverUrl()
  )}:${encodeURIComponent(mx.getUserId() ?? '')}:`;
  const since = Number(storageRead(`${storagePrefix}since`)) || Date.now();
  storageWrite(`${storagePrefix}since`, String(since));
  const store: UsageStore = {
    shards: new Map(),
    remote: new Map(),
    remoteVersion: 0,
    listeners: new Set(),
    revision: 0,
    writer: crypto.randomUUID(),
    chunk: 0,
    since,
    storagePrefix,
    floor: readUsageFloor(readJson(`${storagePrefix}floor`)),
    flushing: false,
    stopped: false,
    reactions: new Map(),
  };
  mx.store.accountData.forEach((event, type) => {
    if (type.startsWith(EMOJI_USAGE_PREFIX)) store.remote.set(type, event);
  });
  storageKeys().forEach((key) => {
    if (key.startsWith(`${storagePrefix}reaction:`) || key.startsWith(`${storagePrefix}edit:`)) {
      const intent = readJson(key) as { at?: number };
      if (!intent.at || intent.at < Date.now() - EMOJI_HISTORY_MAX_AGE) storageWrite(key, null);
      return;
    }
    if (!key.startsWith(`${storagePrefix}${EMOJI_USAGE_PREFIX}`)) return;
    const data = readJson(key);
    const floor = readUsageFloor(data);
    if (compareUsagePosition(floor, store.floor) > 0) store.floor = floor;
    store.shards.set(key.slice(storagePrefix.length), {
      operations: readUsageOperations(data),
      dirty: (data as { dirty?: boolean }).dirty !== false,
    });
  });
  stores.set(mx, store);
  compactStore(store);
  return store;
};

/** Encrypt the journal with existing SSSS keys; never fall back to plaintext.
 * If recovery is locked/not configured, local learning and its durable queue
 * keep working. A later unlock/sync retries without introducing any new UI.
 */
export async function flushEmojiUsage(mx: MatrixClient): Promise<void> {
  const store = getStore(mx);
  if (store.flushing || store.stopped) return;
  if (store.timer) clearTimeout(store.timer);
  store.timer = undefined;
  store.flushing = true;
  compactStore(store);
  try {
    await [...store.shards.entries()]
      .filter(([, shard]) => shard.dirty)
      .reduce(async (previous, [type, shard]) => {
        await previous;
        if (store.stopped) return;
        shard.dirty = false;
        const operations = shard.operations.slice();
        try {
          await writeEncryptedEmojiUsage(
            mx,
            type,
            operations.length ? JSON.stringify({ operations, floor: store.floor }) : null
          );
          if (store.stopped) return;
          if (!shard.dirty) {
            if (operations.length) persistShard(store, type, shard);
            else {
              store.shards.delete(type);
              storageWrite(`${store.storagePrefix}${type}`, null);
            }
          }
        } catch {
          shard.dirty = true;
          persistShard(store, type, shard);
        }
      }, Promise.resolve());
  } finally {
    store.flushing = false;
    if (!store.stopped && [...store.shards.values()].some((shard) => shard.dirty)) {
      store.timer = setTimeout(() => {
        store.timer = undefined;
        flushEmojiUsage(mx).catch(() => undefined);
      }, 30000);
    }
  }
}

function scheduleFlush(mx: MatrixClient, store: UsageStore) {
  if (store.timer || store.flushing || store.stopped) return;
  store.timer = setTimeout(() => {
    store.timer = undefined;
    flushEmojiUsage(mx).catch(() => undefined);
  }, 300);
}

/** Import encrypted chunks, retrying locked chunks after normal account sync. */
export function readRemoteEmojiUsage(mx: MatrixClient): Promise<void> {
  const store = getStore(mx);
  if (store.reading) return store.reading;
  if (store.stopped) return Promise.resolve();
  const version = store.remoteVersion;
  store.reading = (async () => {
    try {
      await [...store.remote.entries()].reduce(async (previousRead, [type, event]) => {
        await previousRead;
        if (store.stopped) return;
        try {
          // Empty account data is a deleted, compacted chunk. Never read the old
          // pre-review plaintext format from the server.
          const empty = Object.keys(event.getContent()).length === 0;
          const text = empty ? undefined : await readEncryptedEmojiUsage(mx, type, event);
          if (store.stopped) return;
          const data = text ? JSON.parse(text) : {};
          const incoming = readUsageOperations(data);
          const floor = readUsageFloor(data);
          if (compareUsagePosition(floor, store.floor) > 0) store.floor = floor;
          const previous = store.shards.get(type);
          const known = new Map(previous?.operations.map((op) => [op.id, op]));
          const { size } = known;
          incoming.forEach((op) => {
            if (!known.has(op.id)) known.set(op.id, op);
          });
          const active = [...known.values()].filter(
            (op) => compareUsagePosition(op, store.floor) > 0
          );
          const missing = active.some((op) => !incoming.some((other) => other.id === op.id));
          const shard = previous ?? { operations: [], dirty: false };
          shard.operations = active;
          shard.dirty = missing || incoming.length !== active.length;
          store.shards.set(type, shard);
          compactStore(store);
          if (shard.operations.length || shard.dirty) persistShard(store, type, shard);
          else {
            store.shards.delete(type);
            storageWrite(`${store.storagePrefix}${type}`, null);
          }
          if (known.size !== size || active.length !== size) notify(store);
          if (store.remote.get(type) === event) store.remote.delete(type);
        } catch {
          /* Keep pending until the existing recovery key is available. */
        }
      }, Promise.resolve());
    } finally {
      store.reading = undefined;
      scheduleFlush(mx, store);
    }
    if (version !== store.remoteVersion) await readRemoteEmojiUsage(mx);
  })();
  return store.reading;
}

export function recordEmojiUsage(mx: MatrixClient, operation: EmojiUsageOperation): void {
  const store = getStore(mx);
  if (
    compareUsagePosition(operation, store.floor) <= 0 ||
    [...store.shards.values()].some((shard) =>
      shard.operations.some((op) => op.id === operation.id)
    )
  )
    return;
  let type = `${EMOJI_USAGE_PREFIX}${store.writer}.${store.chunk}`;
  let shard = store.shards.get(type);
  if (shard && JSON.stringify(shard.operations).length > 24000) {
    store.chunk += 1;
    type = `${EMOJI_USAGE_PREFIX}${store.writer}.${store.chunk}`;
    shard = undefined;
  }
  if (!shard) {
    shard = { operations: [], dirty: true };
    store.shards.set(type, shard);
  }
  shard.operations.push(operation);
  shard.dirty = true;
  compactStore(store);
  persistShard(store, type, shard);
  notify(store);
  scheduleFlush(mx, store);
}

export const getEmojiUsageRevision = (mx: MatrixClient): number => getStore(mx).revision;
export const getEmojiUsageOperations = (mx: MatrixClient): EmojiUsageOperation[] =>
  [...getStore(mx).shards.values()].flatMap((shard) => shard.operations);
export const subscribeEmojiUsage = (mx: MatrixClient, listener: () => void): (() => void) => {
  const store = getStore(mx);
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
};
export function prepareReactionUsage(mx: MatrixClient, txnId: string, joined: boolean): void {
  const store = getStore(mx);
  const kind = joined ? 'join' : 'reaction';
  store.reactions.set(txnId, kind);
  storageWrite(`${store.storagePrefix}reaction:${txnId}`, JSON.stringify({ kind, at: Date.now() }));
}

export function prepareMessageEditUsage(
  mx: MatrixClient,
  txnId: string,
  previousContent: Record<string, unknown>
): void {
  const store = getStore(mx);
  storageWrite(
    `${store.storagePrefix}edit:${txnId}`,
    JSON.stringify({
      at: Date.now(),
      emojis: extractMessageEmojis(previousContent),
    })
  );
}
/** Capture only confirmed own sends. Timeline reads and other senders teach nothing. */
export function observeEmojiUsageEvent(
  mx: MatrixClient,
  event: MatrixEvent,
  localEcho = false
): void {
  const store = getStore(mx);
  const id = event.getId();
  const txnId = event.getTxnId() ?? event.getUnsigned().transaction_id;
  if (txnId && event.getSender() === mx.getUserId() && event.status === EventStatus.CANCELLED) {
    store.reactions.delete(txnId);
    storageWrite(`${store.storagePrefix}reaction:${txnId}`, null);
    storageWrite(`${store.storagePrefix}edit:${txnId}`, null);
    return;
  }
  if (
    !id ||
    id.startsWith('~') ||
    !txnId ||
    event.getSender() !== mx.getUserId() ||
    (event.status !== null && event.status !== EventStatus.SENT) ||
    event.isRedacted()
  )
    return;
  // The first v1 run starts fresh. Never import legacy picker counts or old
  // own events encountered while paging backwards through a room.
  if (!localEcho && event.getTs() < store.since) return;
  // A local event retains its construction timestamp through failed sends and
  // retries. Learning begins at successful confirmation, not draft/send creation.
  const at = localEcho ? Date.now() : Math.min(event.getTs(), Date.now());
  const content = event.getOriginalContent();
  if (event.isRedaction()) {
    const target = event.getAssociatedId();
    if (target) recordEmojiUsage(mx, { id, target, at, kind: 'remove', emojis: [] });
    return;
  }
  if (event.getType() === 'm.reaction') {
    const key = content['m.relates_to']?.key;
    const emoji = typeof key === 'string' ? usageEmoji(key, content.shortcode) : undefined;
    if (!emoji) return;
    const source =
      store.reactions.get(txnId) ??
      (readJson(`${store.storagePrefix}reaction:${txnId}`) as { kind?: string }).kind;
    // Other tabs see the same transaction echo, but must not invent its source.
    if (source !== 'join' && source !== 'reaction') return;
    const kind = source === 'join' ? 'join' : 'reaction';
    recordEmojiUsage(mx, { id, target: id, at, kind, emojis: [emoji] });
    store.reactions.delete(txnId);
    storageWrite(`${store.storagePrefix}reaction:${txnId}`, null);
    return;
  }
  if (event.getType() !== 'm.room.message') return;
  const relation = content['m.relates_to'];
  const editTarget =
    relation?.rel_type === 'm.replace' && typeof relation.event_id === 'string'
      ? relation.event_id
      : undefined;
  const editing = editTarget !== undefined;
  const body = editing ? content['m.new_content'] : content;
  if (!body || typeof body !== 'object') return;
  // Media filenames are not authored message text. Only media with a separate
  // filename/body (caption) or formatted caption participates.
  if (
    !['m.text', 'm.notice', 'm.emote'].includes(body.msgtype) &&
    !(typeof body.filename === 'string' && body.body !== body.filename) &&
    typeof body.formatted_body !== 'string'
  )
    return;
  const extracted = extractMessageEmojis(body);
  const original = editTarget
    ? mx.getRoom(event.getRoomId() ?? '')?.findEventById(editTarget)
    : undefined;
  if (!editing && extracted.length === 0) return;
  const editIntent = readJson(`${store.storagePrefix}edit:${txnId}`) as { emojis?: unknown };
  // Only the sending session/persisted intent knows the pre-edit content. An
  // unrelated tab must wait for that contribution rather than guess a baseline.
  if (editing && !localEcho && !Array.isArray(editIntent.emojis)) return;
  const baseline =
    readUsageOperations({
      operations: [
        {
          id,
          target: editTarget ?? id,
          at,
          kind: 'edit',
          emojis: editIntent.emojis ?? extractMessageEmojis(original?.getOriginalContent() ?? {}),
        },
      ],
    })[0]?.emojis ?? [];
  recordEmojiUsage(mx, {
    id,
    target: editTarget ?? id,
    at,
    kind: editing ? 'edit' : 'message',
    emojis: extracted,
    ...(editing ? { baseline } : {}),
  });
  storageWrite(`${store.storagePrefix}edit:${txnId}`, null);
}

export function startEmojiUsageTracking(mx: MatrixClient): () => void {
  const store = getStore(mx);
  if (store.cleanup) return store.cleanup;
  store.stopped = false;
  const onAccountData = (event: MatrixEvent) => {
    if (!event.getType().startsWith(EMOJI_USAGE_PREFIX)) return;
    store.remote.set(event.getType(), event);
    store.remoteVersion += 1;
    readRemoteEmojiUsage(mx).catch(() => undefined);
  };
  const observe = (event: MatrixEvent) => observeEmojiUsageEvent(mx, event);
  const observeLocal = (event: MatrixEvent) => observeEmojiUsageEvent(mx, event, true);
  const onSync = () => {
    readRemoteEmojiUsage(mx).catch(() => undefined);
    scheduleFlush(mx, store);
  };
  mx.on(ClientEvent.AccountData, onAccountData);
  mx.on(RoomEvent.LocalEchoUpdated, observeLocal);
  mx.on(RoomEvent.Timeline, observe);
  mx.on(MatrixEventEvent.Decrypted, observe);
  mx.on(ClientEvent.Sync, onSync);
  onSync();
  store.cleanup = () => {
    store.stopped = true;
    if (store.timer) clearTimeout(store.timer);
    store.timer = undefined;
    mx.removeListener(ClientEvent.AccountData, onAccountData);
    mx.removeListener(RoomEvent.LocalEchoUpdated, observeLocal);
    mx.removeListener(RoomEvent.Timeline, observe);
    mx.removeListener(MatrixEventEvent.Decrypted, observe);
    mx.removeListener(ClientEvent.Sync, onSync);
    store.cleanup = undefined;
  };
  return store.cleanup;
}
export const stopEmojiUsageTracking = (mx: MatrixClient): void => stores.get(mx)?.cleanup?.();
