import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HistoryShare } from '../../backend/protocol.gen';
import {
  forgetHistoryShares,
  historyShareState,
  historyShareText,
  inviteSent,
  shareHistoryAgain,
  subscribeHistoryShare,
} from './historyShare';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const NO_DEVICE: HistoryShare = {
  t: 'failed',
  error: 'none of their devices can receive the keys',
};

test('what an invite left is kept per account, room and invitee, outside any screen', () => {
  inviteSent('acct-a', '!garden:example.org', '@pim:example.org', NO_DEVICE);
  assert.deepEqual(historyShareState('acct-a', '!garden:example.org', '@pim:example.org'), {
    status: 'done',
    share: NO_DEVICE,
  });
  assert.equal(historyShareState('acct-b', '!garden:example.org', '@pim:example.org'), undefined);
  assert.equal(historyShareState('acct-a', '!shed:example.org', '@pim:example.org'), undefined);
  assert.equal(historyShareState('acct-a', '!garden:example.org', '@rue:example.org'), undefined);
  // An invite into a room whose history is not for new members says nothing.
  inviteSent('acct-a', '!garden:example.org', '@pim:example.org', undefined);
  assert.equal(historyShareState('acct-a', '!garden:example.org', '@pim:example.org'), undefined);
});

test('the page says what is known of the keys, no more', () => {
  const user = '@pim:example.org';
  assert.equal(
    historyShareText({ t: 'sent', devices: 2 }, user),
    "The keys of the room's earlier messages were sent to 2 of @pim:example.org's devices."
  );
  assert.equal(
    historyShareText({ t: 'sent', devices: 1 }, user),
    "The keys of the room's earlier messages were sent to one of @pim:example.org's devices."
  );
  assert.equal(
    historyShareText({ t: 'noKeys' }, user),
    "There were no keys to share for the room's earlier messages."
  );
  assert.equal(
    historyShareText(NO_DEVICE, user),
    "The keys of the room's earlier messages could not be sent to @pim:example.org: none of their devices can receive the keys"
  );
  assert.equal(
    historyShareText({ t: 'sentInPart', devices: 3, error: 'the homeserver is unreachable' }, user),
    "The keys of the room's earlier messages were sent to 3 of @pim:example.org's devices, then sending stopped: the homeserver is unreachable. Try again to send them to all of them."
  );
  // Nothing calls them shared or received.
  [
    historyShareText({ t: 'sent', devices: 2 }, user),
    historyShareText({ t: 'sentInPart', devices: 3, error: 'x' }, user),
  ].forEach((text) => assert.doesNotMatch(text, /shared|received/));
});

test('trying again says how many devices the keys were sent to', async () => {
  inviteSent('acct-c', '!r:example.org', '@u:example.org', NO_DEVICE);
  const answer = deferred<HistoryShare>();
  let heard = 0;
  const stop = subscribeHistoryShare(() => {
    heard += 1;
  });
  const done = shareHistoryAgain(
    'acct-c',
    '!r:example.org',
    '@u:example.org',
    () => answer.promise
  );
  assert.deepEqual(historyShareState('acct-c', '!r:example.org', '@u:example.org'), {
    status: 'sharing',
    share: NO_DEVICE,
  });
  answer.resolve({ t: 'sent', devices: 2 });
  await done;
  stop();
  assert.deepEqual(historyShareState('acct-c', '!r:example.org', '@u:example.org'), {
    status: 'done',
    share: { t: 'sent', devices: 2 },
  });
  assert.equal(heard, 2);
});

test('a share sent in part is offered again; a done one or no keys is not', async () => {
  let calls = 0;
  const share = async (): Promise<HistoryShare> => {
    calls += 1;
    return { t: 'sent', devices: 4 };
  };
  // Nothing recorded: nothing to try again.
  await shareHistoryAgain('acct-d', '!r:example.org', '@u:example.org', share);
  inviteSent('acct-d', '!r:example.org', '@u:example.org', { t: 'sent', devices: 1 });
  await shareHistoryAgain('acct-d', '!r:example.org', '@u:example.org', share);
  inviteSent('acct-d', '!r:example.org', '@u:example.org', { t: 'noKeys' });
  await shareHistoryAgain('acct-d', '!r:example.org', '@u:example.org', share);
  assert.equal(calls, 0);

  inviteSent('acct-d', '!r:example.org', '@u:example.org', {
    t: 'sentInPart',
    devices: 1,
    error: 'the homeserver is unreachable',
  });
  await shareHistoryAgain('acct-d', '!r:example.org', '@u:example.org', share);
  assert.equal(calls, 1);
  assert.deepEqual(historyShareState('acct-d', '!r:example.org', '@u:example.org'), {
    status: 'done',
    share: { t: 'sent', devices: 4 },
  });
});

test('a refused try again keeps the offer, with the new reason', async () => {
  inviteSent('acct-e', '!r:example.org', '@u:example.org', NO_DEVICE);
  await shareHistoryAgain('acct-e', '!r:example.org', '@u:example.org', async () => {
    throw new Error('the user is neither invited to nor in the room');
  });
  assert.deepEqual(historyShareState('acct-e', '!r:example.org', '@u:example.org'), {
    status: 'done',
    share: { t: 'failed', error: 'the user is neither invited to nor in the room' },
  });
});

test('of two overlapping tries, only the newer one says what became of the keys', async () => {
  const room = '!r:example.org';
  const user = '@u:example.org';
  inviteSent('acct-f', room, user, NO_DEVICE);
  const older = deferred<HistoryShare>();
  const newer = deferred<HistoryShare>();
  const first = shareHistoryAgain('acct-f', room, user, () => older.promise);
  const second = shareHistoryAgain('acct-f', room, user, () => newer.promise);

  // The newer one answers first, then the older one: the newer one stays.
  newer.resolve({ t: 'failed', error: 'the homeserver is unreachable' });
  await second;
  older.resolve({ t: 'sent', devices: 2 });
  await first;
  assert.deepEqual(historyShareState('acct-f', room, user), {
    status: 'done',
    share: { t: 'failed', error: 'the homeserver is unreachable' },
  });

  // The older one answers first: it is not taken, and the newer one decides.
  const third = deferred<HistoryShare>();
  const fourth = deferred<HistoryShare>();
  const thirdDone = shareHistoryAgain('acct-f', room, user, () => third.promise);
  const fourthDone = shareHistoryAgain('acct-f', room, user, () => fourth.promise);
  third.resolve({ t: 'failed', error: 'older' });
  await thirdDone;
  assert.equal(historyShareState('acct-f', room, user)?.status, 'sharing');
  fourth.resolve({ t: 'sent', devices: 1 });
  await fourthDone;
  assert.deepEqual(historyShareState('acct-f', room, user), {
    status: 'done',
    share: { t: 'sent', devices: 1 },
  });
});

test('a new invite while trying again decides, and removal forgets the account', async () => {
  inviteSent('acct-g', '!r:example.org', '@u:example.org', NO_DEVICE);
  const answer = deferred<HistoryShare>();
  const done = shareHistoryAgain(
    'acct-g',
    '!r:example.org',
    '@u:example.org',
    () => answer.promise
  );
  inviteSent('acct-g', '!r:example.org', '@u:example.org', undefined);
  answer.resolve({ t: 'sent', devices: 3 });
  await done;
  assert.equal(historyShareState('acct-g', '!r:example.org', '@u:example.org'), undefined);

  inviteSent('acct-g', '!r:example.org', '@u:example.org', NO_DEVICE);
  inviteSent('acct-gg', '!r:example.org', '@u:example.org', NO_DEVICE);
  forgetHistoryShares('acct-g');
  assert.equal(historyShareState('acct-g', '!r:example.org', '@u:example.org'), undefined);
  assert.notEqual(historyShareState('acct-gg', '!r:example.org', '@u:example.org'), undefined);
});
