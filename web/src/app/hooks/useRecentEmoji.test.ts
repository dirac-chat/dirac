import test from 'node:test';
import assert from 'node:assert/strict';
import { ClientEvent, MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import { getRecentEmojiSnapshot, subscribeRecentEmoji } from './useRecentEmoji';
import { AccountDataEvent } from '../../types/matrix/accountData';

type Handler = (event: MatrixEvent) => void;

// Minimal stand-in for the client: account-data lookup plus the listener
// bookkeeping the store relies on.
const makeClient = (recent: unknown[] | undefined) => {
  const handlers = new Set<Handler>();
  let event =
    recent === undefined
      ? undefined
      : new MatrixEvent({
          type: AccountDataEvent.ElementRecentEmoji,
          content: { recent_emoji: recent },
        });
  const mx = {
    getAccountData: (type: string) =>
      type === AccountDataEvent.ElementRecentEmoji ? event : undefined,
    on: (name: string, handler: Handler) => {
      assert.equal(name, ClientEvent.AccountData);
      handlers.add(handler);
    },
    removeListener: (name: string, handler: Handler) => {
      assert.equal(name, ClientEvent.AccountData);
      handlers.delete(handler);
    },
  };
  return {
    mx: mx as unknown as MatrixClient,
    listenerCount: () => handlers.size,
    // Replaces the account-data event, as the SDK does on a sync update, then
    // emits it.
    update: (nextRecent: unknown[]) => {
      event = new MatrixEvent({
        type: AccountDataEvent.ElementRecentEmoji,
        content: { recent_emoji: nextRecent },
      });
      handlers.forEach((h) => h(event as MatrixEvent));
    },
    emitOther: () => {
      const other = new MatrixEvent({ type: 'm.other', content: {} });
      handlers.forEach((h) => h(other));
    },
  };
};

test('one client listener is shared by all subscribers and removed with the last one', () => {
  const client = makeClient([['😀', 3]]);
  const unsubA = subscribeRecentEmoji(client.mx, () => undefined);
  const unsubB = subscribeRecentEmoji(client.mx, () => undefined);
  const unsubC = subscribeRecentEmoji(client.mx, () => undefined);
  assert.equal(client.listenerCount(), 1);
  unsubA();
  unsubB();
  assert.equal(client.listenerCount(), 1);
  unsubC();
  assert.equal(client.listenerCount(), 0);
  // Re-subscribing after teardown attaches again.
  const unsubD = subscribeRecentEmoji(client.mx, () => undefined);
  assert.equal(client.listenerCount(), 1);
  unsubD();
  assert.equal(client.listenerCount(), 0);
});

test('snapshot is parsed once per account-data event and sorted by usage', () => {
  const client = makeClient([
    ['😀', 3],
    ['🎉', 9],
    ['mxc://x/y', 5, 'party'],
  ]);
  const first = getRecentEmojiSnapshot(client.mx);
  assert.equal(getRecentEmojiSnapshot(client.mx), first, 'same reference while unchanged');
  assert.deepEqual(
    first.map((e) => ('url' in e ? e.shortcode : e.unicode)),
    ['🎉', 'party', '😀']
  );
});

test('an account-data update notifies subscribers and yields a fresh snapshot', () => {
  const client = makeClient([['😀', 1]]);
  let notified = 0;
  const unsub = subscribeRecentEmoji(client.mx, () => {
    notified += 1;
  });
  const before = getRecentEmojiSnapshot(client.mx);

  client.emitOther();
  assert.equal(notified, 0, 'unrelated account data is ignored');
  assert.equal(getRecentEmojiSnapshot(client.mx), before);

  client.update([['🎉', 2]]);
  assert.equal(notified, 1);
  const after = getRecentEmojiSnapshot(client.mx);
  assert.notEqual(after, before);
  assert.deepEqual(
    after.map((e) => ('url' in e ? e.shortcode : e.unicode)),
    ['🎉']
  );
  unsub();
});

test('an update that lands while nobody is subscribed is still picked up', () => {
  const client = makeClient([['😀', 1]]);
  const before = getRecentEmojiSnapshot(client.mx);
  client.update([['🎉', 2]]);
  const after = getRecentEmojiSnapshot(client.mx);
  assert.notEqual(after, before);
  assert.equal(after.length, 1);
});

test('no account data yields a stable empty list', () => {
  const client = makeClient(undefined);
  const a = getRecentEmojiSnapshot(client.mx);
  assert.deepEqual(a, []);
  assert.equal(getRecentEmojiSnapshot(client.mx), a);
});
