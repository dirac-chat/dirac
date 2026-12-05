import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// The module reads `window.localStorage`, which Node has not: a page's is
// stubbed, and kept across a "reload" (a fresh look at the store).
const stored = new Map<string, string>();
const globals = globalThis as unknown as Record<string, unknown>;
globals.window = {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      stored.set(key, value);
    },
    removeItem: (key: string) => {
      stored.delete(key);
    },
  },
  crypto: { randomUUID },
};

const load = () => import('./movedTexts');

const ME = '@me:example.org';
const held = { account: ME, from: '!held:example.org', txnId: 'txn1', to: '!sealed:example.org' };

test('a moved text comes back after a reload until it has left the composer', async () => {
  const { composerSent, moveCancelled, movesToRestore, rememberMove } = await load();
  stored.clear();
  const move = rememberMove({ ...held, text: 'meet at the north gate' });
  moveCancelled(move.id);
  // Reloaded: the composer's draft is gone, the record is not.
  assert.deepEqual(
    movesToRestore(ME).map((each) => [each.to, each.text]),
    [['!sealed:example.org', 'meet at the north gate']]
  );
  assert.deepEqual(movesToRestore('@other:example.org'), []);
  // Sent from another room's composer: still there.
  composerSent(ME, '!elsewhere:example.org', 'meet at the north gate');
  assert.equal(movesToRestore(ME).length, 1);
  // Another message from that composer: still there.
  composerSent(ME, '!sealed:example.org', 'something else');
  assert.equal(movesToRestore(ME).length, 1);
  composerSent(ME, '!sealed:example.org', 'meet at the north gate');
  assert.deepEqual(movesToRestore(ME), []);
  assert.equal(stored.size, 0);
});

test('a move cut off before the held message was cancelled is found by its transaction ID', async () => {
  const { composerSent, moveCancelled, movesToRestore, rememberMove, unfinishedMoveOf } =
    await load();
  stored.clear();
  const move = rememberMove({ ...held, text: 'meet at the north gate' });
  // Reloaded before the cancel answered: the text is put back, and the row of
  // the held message finds the move by its transaction ID.
  assert.equal(movesToRestore(ME).length, 1);
  assert.equal(unfinishedMoveOf(ME, 'txn1')?.id, move.id);
  // Sent from the composer before the row showed: the row still cancels it.
  composerSent(ME, '!sealed:example.org', 'meet at the north gate');
  assert.equal(unfinishedMoveOf(ME, 'txn1')?.id, move.id);
  moveCancelled(move.id);
  assert.equal(unfinishedMoveOf(ME, 'txn1'), undefined);
  assert.equal(stored.size, 0);
});

test('a move whose message was already on its way is forgotten', async () => {
  const { forgetMove, movesToRestore, rememberMove, unfinishedMoveOf } = await load();
  stored.clear();
  const move = rememberMove({ ...held, text: 'meet at the north gate' });
  forgetMove(move.id);
  assert.deepEqual(movesToRestore(ME), []);
  assert.equal(unfinishedMoveOf(ME, 'txn1'), undefined);
});

test('a move that cannot be written down does not happen', async () => {
  const { movesToRestore, rememberMove } = await load();
  stored.clear();
  const storage = (globals.window as { localStorage: { setItem: unknown } }).localStorage;
  const { setItem } = storage;
  storage.setItem = () => {
    throw new Error('quota');
  };
  try {
    assert.throws(() => rememberMove({ ...held, text: 'meet at the north gate' }));
  } finally {
    storage.setItem = setItem;
  }
  assert.deepEqual(movesToRestore(ME), []);
});

test('a move cut off before its message was cancelled cancels it before the text comes back', async () => {
  const { reconcileMoves, rememberMove, movesToRestore } = await load();
  stored.clear();
  const order: string[] = [];
  const cut = rememberMove({ ...held, text: 'cut off' });
  const sending = rememberMove({ ...held, txnId: 'txn2', text: 'on its way' });
  const unknown = rememberMove({ ...held, txnId: 'txn3', text: 'not known' });
  const gone = rememberMove({ ...held, txnId: 'txn4', text: 'gone' });
  const fates: Record<string, 'cancelled' | 'sending' | 'gone' | 'unknown'> = {
    txn1: 'cancelled',
    txn2: 'sending',
    txn3: 'unknown',
    txn4: 'gone',
  };
  await reconcileMoves(
    ME,
    async (move) => {
      order.push(`cancel ${move.txnId}`);
      return fates[move.txnId ?? ''];
    },
    (move) => order.push(`stage ${move.text}`)
  );
  assert.deepEqual(order, [
    'cancel txn1',
    'stage cut off',
    'cancel txn2',
    'cancel txn3',
    'cancel txn4',
    'stage gone',
  ]);
  const left = movesToRestore(ME);
  // The message on its way, and the one whose fate is not known, keep their
  // record for the next start, uncancelled and not staged: nothing is lost
  // if this tab closes.
  assert.equal(left.find((move) => move.id === sending.id)?.cancelled, false);
  assert.equal(left.find((move) => move.id === unknown.id)?.cancelled, false);
  assert.equal(left.find((move) => move.id === cut.id)?.cancelled, true);
  assert.equal(left.find((move) => move.id === gone.id)?.cancelled, true);
});
