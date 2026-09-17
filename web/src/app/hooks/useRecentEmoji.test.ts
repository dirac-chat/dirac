import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  ClientEvent,
  EventStatus,
  MatrixClient,
  MatrixEvent,
  RoomEvent,
  SecretStorage,
} from 'matrix-js-sdk';
import { getRecentEmojiSnapshot, subscribeRecentEmoji } from './useRecentEmoji';
import {
  flushEmojiUsage,
  getEmojiUsageOperations,
  observeEmojiUsageEvent,
  prepareReactionUsage,
  recordEmojiUsage,
  readRemoteEmojiUsage,
  startEmojiUsageTracking,
} from '../plugins/emoji-usage-store';
import { EmojiUsageOperation, normalizeEmojiKey, scoreEmojiUsage } from '../plugins/emoji-usage';

// Local storage survives simulated client restarts; each test uses its own account.
const memory = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    get length() {
      return memory.size;
    },
    key: (index: number) => [...memory.keys()][index] ?? null,
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memory.set(key, value);
    },
    removeItem: (key: string) => {
      memory.delete(key);
    },
  },
});
let account = 0;
const makeClient = (
  user = `@test${(account += 1)}:server`,
  initial = new Map<string, MatrixEvent>()
) => {
  const emitter = new EventEmitter();
  const writes: Array<{ type: string; content: unknown }> = [];
  let fail = false;
  let locked = false;
  let cachedBackup = false;
  const mx = Object.assign(emitter, {
    store: { accountData: initial },
    getUserId: () => user,
    getHomeserverUrl: () => 'https://server',
    getRoom: () => undefined,
    getCrypto: () => ({
      getSessionBackupPrivateKey: async () => (cachedBackup ? new Uint8Array(32).fill(9) : null),
    }),
    getAccountDataFromServer: async (type: string) => initial.get(type)?.getContent(),
    setAccountData: async (type: string, content: unknown) => {
      if (fail) throw new Error('offline');
      writes.push({ type, content });
      const event = new MatrixEvent({ type, content } as never);
      initial.set(type, event);
      emitter.emit(ClientEvent.AccountData, event);
    },
  }) as unknown as MatrixClient;
  mx.setAccountDataRaw = mx.setAccountData.bind(mx);
  initial.set(
    'm.secret_storage.default_key',
    new MatrixEvent({ type: 'm.secret_storage.default_key', content: { key: 'test-key' } })
  );
  initial.set(
    'm.secret_storage.key.test-key',
    new MatrixEvent({
      type: 'm.secret_storage.key.test-key',
      content: { algorithm: 'm.secret_storage.v1.aes-hmac-sha2' },
    })
  );
  Object.defineProperty(mx, 'secretStorage', {
    value: new SecretStorage.ServerSideSecretStorageImpl(mx, {
      getSecretStorageKey: async ({ keys }) => {
        if (locked) throw new Error('recovery locked');
        return [Object.keys(keys)[0], new Uint8Array(32).fill(7)];
      },
    }),
  });
  const stop = startEmojiUsageTracking(mx);
  const receive = (type: string, content: unknown) => {
    const event = new MatrixEvent({ type, content } as never);
    initial.set(type, event);
    emitter.emit(ClientEvent.AccountData, event);
  };
  return {
    mx,
    emitter,
    writes,
    stop,
    receive,
    setOffline: (value: boolean) => {
      fail = value;
    },
    setLocked: (value: boolean) => {
      locked = value;
    },
    setCachedBackup: (value: boolean) => {
      cachedBackup = value;
    },
  };
};
const operation = (
  id: string,
  kind: EmojiUsageOperation['kind'],
  key = '😂'
): EmojiUsageOperation => ({ id, target: id, at: Date.now(), kind, emojis: [{ key }] });
const event = (
  mx: MatrixClient,
  id: string,
  type: string,
  content: object,
  sender = mx.getUserId()
) =>
  new MatrixEvent({
    event_id: id,
    room_id: '!room:server',
    sender,
    type,
    content,
    origin_server_ts: Date.now(),
    unsigned: { transaction_id: `txn-${id}` },
  } as never);
const message = (mx: MatrixClient, id: string, body: string) =>
  event(mx, id, 'm.room.message', { msgtype: 'm.text', body });

test('all subscribers share one tracker listener and cached lists; cleanup detaches it', () => {
  const client = makeClient();
  const a = subscribeRecentEmoji(client.mx, () => undefined);
  const b = subscribeRecentEmoji(client.mx, () => undefined);
  assert.equal(client.emitter.listenerCount(ClientEvent.AccountData), 1);
  const before = getRecentEmojiSnapshot(client.mx);
  assert.equal(getRecentEmojiSnapshot(client.mx), before);
  recordEmojiUsage(client.mx, operation('$a', 'message'));
  assert.notEqual(getRecentEmojiSnapshot(client.mx), before);
  assert.equal(getRecentEmojiSnapshot(client.mx), getRecentEmojiSnapshot(client.mx));
  a();
  b();
  client.stop();
  assert.equal(client.emitter.listenerCount(ClientEvent.AccountData), 0);
  assert.equal(client.emitter.listenerCount(RoomEvent.LocalEchoUpdated), 0);
});

test('legacy counts are ignored and contextual snapshots are ranked independently', () => {
  const client = makeClient();
  client.receive('io.element.recent_emoji', { recent_emoji: [['👍', 10000]] });
  assert.deepEqual(getRecentEmojiSnapshot(client.mx), []);
  recordEmojiUsage(client.mx, operation('$message', 'message', '😂'));
  recordEmojiUsage(client.mx, operation('$reaction', 'reaction', '👍'));
  const key = (emoji: ReturnType<typeof getRecentEmojiSnapshot>[number]) =>
    'url' in emoji ? emoji.url : normalizeEmojiKey(emoji.unicode);
  assert.equal(key(getRecentEmojiSnapshot(client.mx, 'message')[0]), '😂');
  assert.equal(key(getRecentEmojiSnapshot(client.mx, 'reaction')[0]), '👍');
  client.stop();
});

test('failed/pending sends and other people never teach; success/retry/echo counts once', () => {
  const client = makeClient();
  const pending = message(client.mx, '$sent', '😂😂');
  pending.status = EventStatus.NOT_SENT;
  client.emitter.emit(RoomEvent.LocalEchoUpdated, pending);
  observeEmojiUsageEvent(
    client.mx,
    event(client.mx, '$other', 'm.room.message', { msgtype: 'm.text', body: '👍' }, '@other:server')
  );
  assert.deepEqual(getEmojiUsageOperations(client.mx), []);
  pending.status = EventStatus.SENT;
  client.emitter.emit(RoomEvent.LocalEchoUpdated, pending);
  pending.status = null;
  client.emitter.emit(RoomEvent.Timeline, pending);
  assert.equal(getEmojiUsageOperations(client.mx).length, 1);
  assert.equal(getEmojiUsageOperations(client.mx)[0].emojis.length, 1);
  client.stop();
});

test('existing-chip provenance survives confirmation and repeated echoes', () => {
  const client = makeClient();
  const reaction = event(client.mx, '$join', 'm.reaction', {
    'm.relates_to': { rel_type: 'm.annotation', key: '👍', event_id: '$target' },
  });
  prepareReactionUsage(client.mx, 'txn-$join', true);
  observeEmojiUsageEvent(client.mx, reaction);
  observeEmojiUsageEvent(client.mx, reaction);
  assert.equal(getEmojiUsageOperations(client.mx)[0].kind, 'join');
  const picker = event(client.mx, '$picker', 'm.reaction', {
    'm.relates_to': { rel_type: 'm.annotation', key: '👍', event_id: '$target' },
  });
  prepareReactionUsage(client.mx, 'txn-$picker', false);
  observeEmojiUsageEvent(client.mx, picker);
  assert.equal(getEmojiUsageOperations(client.mx)[1].kind, 'reaction');
  client.stop();
});

test('confirmed redaction undoes a joined reaction, not an unrelated message', () => {
  const client = makeClient();
  recordEmojiUsage(client.mx, operation('$reaction', 'join', '👍'));
  recordEmojiUsage(client.mx, operation('$message', 'message', '👍'));
  const removal = event(client.mx, '$redaction', 'm.room.redaction', {});
  removal.event.redacts = '$reaction';
  removal.status = EventStatus.NOT_SENT;
  observeEmojiUsageEvent(client.mx, removal);
  assert.equal(getEmojiUsageOperations(client.mx).length, 2);
  removal.status = EventStatus.SENT;
  observeEmojiUsageEvent(client.mx, removal);
  const score = scoreEmojiUsage(getEmojiUsageOperations(client.mx), Date.now())[0];
  assert.ok(Math.abs(score.message - 1) < 0.00001);
  assert.ok(Math.abs(score.reaction - 0.25) < 0.00001);
  client.stop();
});

test('captions count; sticker and filename emojis do not', () => {
  const client = makeClient();
  observeEmojiUsageEvent(
    client.mx,
    event(client.mx, '$caption', 'm.room.message', {
      msgtype: 'm.image',
      filename: 'photo.png',
      body: '😂',
    })
  );
  observeEmojiUsageEvent(
    client.mx,
    event(client.mx, '$file', 'm.room.message', {
      msgtype: 'm.image',
      filename: '👍.png',
      body: '👍.png',
    })
  );
  observeEmojiUsageEvent(client.mx, event(client.mx, '$sticker', 'm.sticker', { body: '🎉' }));
  assert.equal(getEmojiUsageOperations(client.mx).length, 1);
  assert.equal(getEmojiUsageOperations(client.mx)[0].emojis[0].key, '😂');
  client.stop();
});

test('cross-device concurrent chunks merge and stale echoes cannot overwrite learned actions', async () => {
  const a = makeClient();
  const b = makeClient();
  recordEmojiUsage(a.mx, operation('$a', 'message', '😂'));
  recordEmojiUsage(b.mx, operation('$b', 'reaction', '👍'));
  await Promise.all([flushEmojiUsage(a.mx), flushEmojiUsage(b.mx)]);
  const [aw] = a.writes;
  const [bw] = b.writes;
  assert.notEqual(aw.type, bw.type);
  a.receive(bw.type, bw.content);
  b.receive(aw.type, aw.content);
  await Promise.all([readRemoteEmojiUsage(a.mx), readRemoteEmojiUsage(b.mx)]);
  assert.deepEqual(getRecentEmojiSnapshot(a.mx), getRecentEmojiSnapshot(b.mx));
  a.receive(aw.type, {});
  await readRemoteEmojiUsage(a.mx);
  await flushEmojiUsage(a.mx);
  assert.equal(getEmojiUsageOperations(a.mx).length, 2);
  assert.equal(a.writes.length, 2);
  a.stop();
  b.stop();
});

test('offline writes remain pending and can be retried without counting again', async () => {
  const client = makeClient();
  client.setOffline(true);
  recordEmojiUsage(client.mx, operation('$a', 'message'));
  await flushEmojiUsage(client.mx);
  assert.equal(client.writes.length, 0);
  client.setOffline(false);
  await flushEmojiUsage(client.mx);
  assert.equal(client.writes.length, 1);
  const [{ type, content }] = client.writes;
  client.receive(type, content);
  assert.equal(getEmojiUsageOperations(client.mx).length, 1);
  client.stop();
});

test('encrypted v1 account data loads without subscribers', async () => {
  const source = makeClient();
  recordEmojiUsage(source.mx, operation('$initial', 'message'));
  await flushEmojiUsage(source.mx);
  const [{ type, content }] = source.writes;
  const client = makeClient(
    undefined,
    new Map([[type, new MatrixEvent({ type, content } as never)]])
  );
  await readRemoteEmojiUsage(client.mx);
  assert.equal(getRecentEmojiSnapshot(client.mx).length, 1);
  source.stop();
  client.stop();
});

test('offline journal and joined-reaction provenance survive a client restart', async () => {
  const first = makeClient();
  const user = first.mx.getUserId() ?? '';
  prepareReactionUsage(first.mx, 'txn-$recover', true);
  recordEmojiUsage(first.mx, operation('$offline-message', 'message'));
  first.stop();
  const restored = makeClient(user);
  assert.equal(getEmojiUsageOperations(restored.mx).length, 1);
  observeEmojiUsageEvent(
    restored.mx,
    event(restored.mx, '$recover', 'm.reaction', {
      'm.relates_to': { rel_type: 'm.annotation', key: '👍', event_id: '$target' },
    })
  );
  assert.equal(
    getEmojiUsageOperations(restored.mx).find((op) => op.id === '$recover')?.kind,
    'join'
  );
  await flushEmojiUsage(restored.mx);
  assert.equal(restored.writes.length, 2);
  restored.stop();
});

test('a locally confirmed send is learned despite server clock skew; old timeline history is not', () => {
  const client = makeClient();
  const past = message(client.mx, '$past', '👍');
  past.event.origin_server_ts = Date.now() - 60000;
  client.emitter.emit(RoomEvent.Timeline, past);
  assert.equal(getEmojiUsageOperations(client.mx).length, 0);
  past.status = EventStatus.SENT;
  client.emitter.emit(RoomEvent.LocalEchoUpdated, past);
  assert.equal(getEmojiUsageOperations(client.mx).length, 1);
  client.stop();
});

test('a delayed retry receives fresh credit when it succeeds', () => {
  const client = makeClient();
  const delayed = message(client.mx, '$delayed', '😂');
  delayed.event.origin_server_ts = Date.now() - 14 * 24 * 60 * 60 * 1000;
  delayed.status = EventStatus.SENT;
  client.emitter.emit(RoomEvent.LocalEchoUpdated, delayed);
  const score = scoreEmojiUsage(getEmojiUsageOperations(client.mx), Date.now())[0];
  assert.ok(Math.abs(score.message - 1) < 0.00001);
  client.stop();
});

test('encrypted message identities and emoji content never appear in plaintext account data', async () => {
  const client = makeClient();
  const secret = message(client.mx, '$confidential-message', '🤰');
  secret.makeEncrypted(
    'm.room.encrypted',
    { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'ciphertext' },
    'curve',
    'ed'
  );
  secret.status = EventStatus.SENT;
  client.emitter.emit(RoomEvent.LocalEchoUpdated, secret);
  await flushEmojiUsage(client.mx);
  assert.equal(client.writes.length, 1);
  const wire = JSON.stringify(client.writes);
  assert.equal(wire.includes('🤰'), false);
  assert.equal(wire.includes('$confidential-message'), false);
  assert.ok(wire.includes('ciphertext'));
  const decrypted = await client.mx.secretStorage.get(client.writes[0].type);
  assert.ok(decrypted?.includes('🤰'));
  client.stop();
});

test('locked recovery keeps learning local, then syncs encrypted on unlock', async () => {
  const client = makeClient();
  client.setLocked(true);
  recordEmojiUsage(client.mx, operation('$locked', 'message'));
  await flushEmojiUsage(client.mx);
  assert.equal(client.writes.length, 0);
  assert.equal(getRecentEmojiSnapshot(client.mx).length, 1);
  client.setLocked(false);
  await flushEmojiUsage(client.mx);
  assert.equal(client.writes.length, 1);
  assert.equal(JSON.stringify(client.writes).includes('$locked'), false);
  client.stop();
});

test('persisted Rust recovery keys allow encrypted sync after an ordinary reload without SSSS unlock', async () => {
  const source = makeClient();
  source.setLocked(true);
  source.setCachedBackup(true);
  recordEmojiUsage(source.mx, operation('$cached-key', 'message'));
  await flushEmojiUsage(source.mx);
  assert.equal(source.writes.length, 1);
  assert.equal(JSON.stringify(source.writes).includes('$cached-key'), false);
  const receiver = makeClient();
  receiver.setLocked(true);
  receiver.setCachedBackup(true);
  receiver.receive(source.writes[0].type, source.writes[0].content);
  await readRemoteEmojiUsage(receiver.mx);
  assert.equal(getRecentEmojiSnapshot(receiver.mx).length, 1);
  source.stop();
  receiver.stop();
});

test('a second live tab cannot turn a joined reaction echo into full credit', async () => {
  const sender = makeClient();
  const other = makeClient(sender.mx.getUserId() ?? '');
  prepareReactionUsage(sender.mx, 'txn-$shared-join', true);
  const sent = event(sender.mx, '$shared-join', 'm.reaction', {
    'm.relates_to': { key: '👍', event_id: '$target', rel_type: 'm.annotation' },
  });
  sent.status = EventStatus.SENT;
  sender.emitter.emit(RoomEvent.LocalEchoUpdated, sent);
  sent.status = null;
  other.emitter.emit(RoomEvent.Timeline, sent);
  assert.equal(getEmojiUsageOperations(other.mx).length, 0);
  await flushEmojiUsage(sender.mx);
  other.receive(sender.writes[0].type, sender.writes[0].content);
  await readRemoteEmojiUsage(other.mx);
  assert.ok(
    Math.abs(scoreEmojiUsage(getEmojiUsageOperations(other.mx), Date.now())[0].reaction - 0.5) <
      0.00001
  );
  sender.stop();
  other.stop();
});

test('duplicate copies occupy only one physical history record across shards', async () => {
  const client = makeClient();
  const duplicate = operation('$replicated', 'message');
  await client.mx.secretStorage.store(
    'chat.dirac.emoji_usage.v1.a',
    JSON.stringify({ operations: [duplicate] })
  );
  await client.mx.secretStorage.store(
    'chat.dirac.emoji_usage.v1.b',
    JSON.stringify({ operations: [duplicate] })
  );
  await readRemoteEmojiUsage(client.mx);
  assert.equal(getEmojiUsageOperations(client.mx).length, 1);
  client.stop();
});
