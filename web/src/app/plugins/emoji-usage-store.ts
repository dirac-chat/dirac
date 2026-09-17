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
  EmojiUsageOperation,
  extractMessageEmojis,
  readUsageOperations,
  usageEmoji,
} from './emoji-usage';

type Shard = { operations: EmojiUsageOperation[]; dirty: boolean };
type UsageStore = {
  shards: Map<string, Shard>;
  listeners: Set<() => void>;
  revision: number;
  writer: string;
  chunk: number;
  since: number;
  storagePrefix: string;
  reactions: Map<string, 'reaction' | 'join'>;
  timer?: ReturnType<typeof setTimeout>;
  flushing: boolean;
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
    /* Storage failure must never prevent sending. */
  }
};

const notify = (store: UsageStore) => {
  store.revision += 1;
  store.listeners.forEach((listener) => listener());
};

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
    listeners: new Set(),
    revision: 0,
    writer: globalThis.crypto.randomUUID(),
    chunk: 0,
    since,
    storagePrefix,
    flushing: false,
    stopped: false,
    reactions: new Map(),
  };
  mx.store.accountData.forEach((event, type) => {
    if (type.startsWith(EMOJI_USAGE_PREFIX)) {
      store.shards.set(type, { operations: readUsageOperations(event.getContent()), dirty: false });
    }
  });
  try {
    const storage = globalThis.localStorage;
    Array.from({ length: storage?.length ?? 0 }, (_, index) => storage.key(index)).forEach(
      (key) => {
        if (!key) return;
        if (!key.startsWith(`${storagePrefix}${EMOJI_USAGE_PREFIX}`)) return;
        const type = key.slice(storagePrefix.length);
        const operations = readUsageOperations(JSON.parse(storageRead(key) ?? '{}'));
        const known = new Map(store.shards.get(type)?.operations.map((op) => [op.id, op]));
        operations.forEach((op) => known.set(op.id, op));
        store.shards.set(type, { operations: [...known.values()], dirty: true });
      }
    );
  } catch {
    /* Ignore an unreadable local cache. The account data is authoritative. */
  }
  stores.set(mx, store);
  return store;
};

const persistShard = (store: UsageStore, type: string, shard: Shard) => {
  storageWrite(`${store.storagePrefix}${type}`, JSON.stringify({ operations: shard.operations }));
};

// Each live writer has its own small account-data chunks. Two devices/tabs never
// overwrite a shared counter. Records are immutable and merge by event ID.
// Retaining contributions also makes removals reverse the original decayed
// weight instead of subtracting a fresh point from somebody else's usage.
export async function flushEmojiUsage(mx: MatrixClient): Promise<void> {
  const store = getStore(mx);
  if (store.flushing || store.stopped) return;
  if (store.timer) clearTimeout(store.timer);
  store.timer = undefined;
  store.flushing = true;
  try {
    const entries = [...store.shards.entries()].filter(([, shard]) => shard.dirty);
    // Serialize writes to avoid bursting one request per restored chunk.
    await entries.reduce(async (previous, [type, shard]) => {
      await previous;
      if (store.stopped) return;
      shard.dirty = false;
      const operations = shard.operations.slice();
      try {
        // One SDK write path; local snapshots update immediately without waiting
        // for /sync. The durable cache stays until the remote echo includes it.
        await mx.setAccountDataRaw(
          type as Parameters<MatrixClient['setAccountDataRaw']>[0],
          { operations } as never
        );
      } catch {
        shard.dirty = true;
      }
    }, Promise.resolve());
  } finally {
    store.flushing = false;
    if (!store.stopped && [...store.shards.values()].some((shard) => shard.dirty)) {
      store.timer = setTimeout(() => {
        store.timer = undefined;
        flushEmojiUsage(mx).catch(() => undefined);
      }, 5000);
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

export function recordEmojiUsage(mx: MatrixClient, operation: EmojiUsageOperation): void {
  const store = getStore(mx);
  if (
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
  store.reactions.set(txnId, joined ? 'join' : 'reaction');
  storageWrite(`${store.storagePrefix}reaction:${txnId}`, joined ? 'join' : 'reaction');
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
  const at = Math.min(event.getTs(), Date.now());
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
      store.reactions.get(txnId) ?? storageRead(`${store.storagePrefix}reaction:${txnId}`);
    const kind = source === 'join' ? 'join' : 'reaction';
    recordEmojiUsage(mx, { id, target: id, at, kind, emojis: [emoji] });
    // Keep provenance for repeated echoes/recovery; removing it too early could
    // turn a joined reaction into full credit after a crash before account sync.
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
  recordEmojiUsage(mx, {
    id,
    target: editTarget ?? id,
    at,
    kind: editing ? 'edit' : 'message',
    emojis: extracted,
    ...(editing ? { baseline: extractMessageEmojis(original?.getOriginalContent() ?? {}) } : {}),
  });
}

export function startEmojiUsageTracking(mx: MatrixClient): () => void {
  const store = getStore(mx);
  if (store.cleanup) return store.cleanup;
  store.stopped = false;
  const onAccountData = (event: MatrixEvent) => {
    const type = event.getType();
    if (!type.startsWith(EMOJI_USAGE_PREFIX)) return;
    const incoming = readUsageOperations(event.getContent());
    const previous = store.shards.get(type);
    const known = new Map(previous?.operations.map((op) => [op.id, op]));
    const { size } = known;
    incoming.forEach((op) => {
      if (!known.has(op.id)) known.set(op.id, op);
    });
    const missing = [...known.keys()].some((id) => !incoming.some((op) => op.id === id));
    const shard = previous ?? { operations: [], dirty: false };
    shard.operations = [...known.values()];
    shard.dirty = missing;
    store.shards.set(type, shard);
    if (missing) {
      persistShard(store, type, shard);
      scheduleFlush(mx, store);
    } else storageWrite(`${store.storagePrefix}${type}`, null);
    if (known.size !== size) notify(store);
  };
  const observe = (event: MatrixEvent) => observeEmojiUsageEvent(mx, event);
  const observeLocal = (event: MatrixEvent) => observeEmojiUsageEvent(mx, event, true);
  const onSync = () => scheduleFlush(mx, store);
  mx.on(ClientEvent.AccountData, onAccountData);
  mx.on(RoomEvent.LocalEchoUpdated, observeLocal);
  mx.on(RoomEvent.Timeline, observe);
  mx.on(MatrixEventEvent.Decrypted, observe);
  mx.on(ClientEvent.Sync, onSync);
  scheduleFlush(mx, store);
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
