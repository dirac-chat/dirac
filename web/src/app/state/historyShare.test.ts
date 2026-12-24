import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary, HistoryShare } from '../../backend/protocol.gen';
import {
  forgetHistoryShares,
  historyShareState,
  historyShareText,
  sendInvite,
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

/** An invite the homeserver took at once, with what became of the keys. */
const invited = (account: string, roomId: string, userId: string, history?: HistoryShare) =>
  sendInvite(account, roomId, userId, async () => history);

const NO_DEVICE: HistoryShare = {
  t: 'failed',
  error: 'none of their devices can receive the keys',
};

test('what an invite left is kept per account, room and invitee, outside any screen', async () => {
  await invited('acct-a', '!garden:example.org', '@pim:example.org', NO_DEVICE);
  assert.deepEqual(historyShareState('acct-a', '!garden:example.org', '@pim:example.org'), {
    status: 'done',
    share: NO_DEVICE,
  });
  assert.equal(historyShareState('acct-b', '!garden:example.org', '@pim:example.org'), undefined);
  assert.equal(historyShareState('acct-a', '!shed:example.org', '@pim:example.org'), undefined);
  assert.equal(historyShareState('acct-a', '!garden:example.org', '@rue:example.org'), undefined);
  // An invite into a room whose history is not for new members says nothing.
  await invited('acct-a', '!garden:example.org', '@pim:example.org', undefined);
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
  await invited('acct-c', '!r:example.org', '@u:example.org', NO_DEVICE);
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
  await invited('acct-d', '!r:example.org', '@u:example.org', { t: 'sent', devices: 1 });
  await shareHistoryAgain('acct-d', '!r:example.org', '@u:example.org', share);
  await invited('acct-d', '!r:example.org', '@u:example.org', { t: 'noKeys' });
  await shareHistoryAgain('acct-d', '!r:example.org', '@u:example.org', share);
  assert.equal(calls, 0);

  await invited('acct-d', '!r:example.org', '@u:example.org', {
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
  await invited('acct-e', '!r:example.org', '@u:example.org', NO_DEVICE);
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
  await invited('acct-f', room, user, NO_DEVICE);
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
  await invited('acct-g', '!r:example.org', '@u:example.org', NO_DEVICE);
  const answer = deferred<HistoryShare>();
  const done = shareHistoryAgain(
    'acct-g',
    '!r:example.org',
    '@u:example.org',
    () => answer.promise
  );
  await invited('acct-g', '!r:example.org', '@u:example.org', undefined);
  answer.resolve({ t: 'sent', devices: 3 });
  await done;
  assert.equal(historyShareState('acct-g', '!r:example.org', '@u:example.org'), undefined);

  await invited('acct-g', '!r:example.org', '@u:example.org', NO_DEVICE);
  await invited('acct-gg', '!r:example.org', '@u:example.org', NO_DEVICE);
  forgetHistoryShares('acct-g');
  assert.equal(historyShareState('acct-g', '!r:example.org', '@u:example.org'), undefined);
  assert.notEqual(historyShareState('acct-gg', '!r:example.org', '@u:example.org'), undefined);
});

test('of two invites on their way, only the newer one says what became of the keys', async () => {
  const room = '!r:example.org';
  const user = '@u:example.org';
  const older = deferred<HistoryShare | undefined>();
  const newer = deferred<HistoryShare | undefined>();
  const first = sendInvite('acct-h', room, user, () => older.promise);
  const second = sendInvite('acct-h', room, user, () => newer.promise);
  // The newer invite's keys could not be sent: Try Again is offered, and the
  // older invite answering afterwards does not take it away.
  newer.resolve(NO_DEVICE);
  await second;
  older.resolve({ t: 'sent', devices: 2 });
  await first;
  assert.deepEqual(historyShareState('acct-h', room, user), { status: 'done', share: NO_DEVICE });

  // A Try Again still on its way when an invite is sent says nothing after it.
  const again = deferred<HistoryShare>();
  const tried = shareHistoryAgain('acct-h', room, user, () => again.promise);
  const third = deferred<HistoryShare | undefined>();
  const sent = sendInvite('acct-h', room, user, () => third.promise);
  // Until the invite answers, the last answer stays shown, no longer as trying again.
  assert.deepEqual(historyShareState('acct-h', room, user), { status: 'done', share: NO_DEVICE });
  again.resolve({ t: 'sent', devices: 5 });
  await tried;
  assert.deepEqual(historyShareState('acct-h', room, user), { status: 'done', share: NO_DEVICE });
  // An invite the homeserver refused leaves what was there, and its error is the caller's.
  third.reject(new Error('the user is banned'));
  await assert.rejects(sent, /the user is banned/);
  assert.deepEqual(historyShareState('acct-h', room, user), { status: 'done', share: NO_DEVICE });
});

test('what the backend lists as failed is tried again without an invite of this session', async () => {
  const room = '!listed:example.org';
  const user = '@u:example.org';
  const again = deferred<HistoryShare>();
  const tried = shareHistoryAgain('acct-l', room, user, () => again.promise, NO_DEVICE);
  assert.deepEqual(historyShareState('acct-l', room, user), {
    status: 'sharing',
    share: NO_DEVICE,
  });
  again.resolve({ t: 'tooLate' });
  await tried;
  assert.deepEqual(historyShareState('acct-l', room, user), {
    status: 'done',
    share: { t: 'tooLate' },
  });
  // Nothing more can be done then.
  await shareHistoryAgain('acct-l', room, user, () => assert.fail('it is too late'));
});

test('an invite answering after its account was removed records nothing', async () => {
  const room = '!r:example.org';
  const user = '@u:example.org';
  const answer = deferred<HistoryShare | undefined>();
  const sent = sendInvite('acct-i', room, user, () => answer.promise);
  forgetHistoryShares('acct-i');
  answer.resolve(NO_DEVICE);
  await sent;
  assert.equal(historyShareState('acct-i', room, user), undefined);

  // So does a Try Again.
  await invited('acct-i', room, user, NO_DEVICE);
  const again = deferred<HistoryShare>();
  const tried = shareHistoryAgain('acct-i', room, user, () => again.promise);
  forgetHistoryShares('acct-i');
  again.resolve({ t: 'sent', devices: 1 });
  await tried;
  assert.equal(historyShareState('acct-i', room, user), undefined);
});

test('a sign-in that ended in another tab takes what its invites left, in this one too', async () => {
  const { watchSignIns } = await import('./signIns');
  const account = '@ended:example.org';
  await invited(account, '!room:example.org', '@guest:example.org', NO_DEVICE);
  assert.ok(historyShareState(account, '!room:example.org', '@guest:example.org'));
  let accounts = [
    { account, slot: 'slot-e', signIn: 'sign-in-e', phase: 'ready' },
  ] as AccountSummary[];
  let changed: () => void = () => undefined;
  const stop = watchSignIns(
    () => accounts,
    (listener) => {
      changed = listener;
      return () => undefined;
    }
  );
  accounts = [];
  changed();
  stop();
  assert.equal(historyShareState(account, '!room:example.org', '@guest:example.org'), undefined);
});
