import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { BackendError } from '../../../backend/client';
import type { AccountSummary } from '../../../backend/protocol.gen';
import type { OutboxEntry } from '../../state/outbox/outbox';
import { watchSignIns } from '../../state/signIns';
import { parkEntries, sessionRefused, takeParkedEntries, untilSessionBack } from './sessionRefusal';

const summary = (patch: Partial<AccountSummary>): AccountSummary =>
  ({
    account: '@pat:example.org',
    signIn: 'sign-in-1',
    phase: 'ready',
    ...patch,
  } as AccountSummary);

/** A store of one account's summary that a test changes. */
const summaries = (first: AccountSummary | undefined) => {
  let value = first;
  const listeners = new Set<() => void>();
  return {
    get: (key: string) => (key === '@pat:example.org' ? value : undefined),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (next: AccountSummary | undefined) => {
      value = next;
      listeners.forEach((listener) => listener());
    },
    listening: () => listeners.size,
  };
};

const entry = (id: string, patch: Partial<OutboxEntry> = {}): OutboxEntry => ({
  id,
  kind: 'media',
  roomId: '!room:example.org',
  createdAt: 1,
  status: 'preparing',
  issued: 0,
  txnIds: [`${id}-txn`],
  journal: 'unwritten',
  items: [],
  ...patch,
});

describe('sessionRefused', () => {
  it('tells the refusal of the session from other failures', () => {
    const refused = new BackendError({
      code: 'matrix',
      message: 'the session ended while the file was uploading',
      matrix: { status: 401, errcode: 'M_UNKNOWN_TOKEN' },
    });
    assert.equal(sessionRefused(refused), true);
    assert.equal(sessionRefused(new BackendError({ code: 'cancelled', message: 'no' })), false);
    assert.equal(
      sessionRefused(
        new BackendError({
          code: 'matrix',
          message: 'no',
          matrix: { status: 403, errcode: 'M_FORBIDDEN' },
        })
      ),
      false
    );
    assert.equal(sessionRefused(new Error('M_UNKNOWN_TOKEN')), false);
  });
});

describe('untilSessionBack', () => {
  it('waits for the session to show ended, then to come back', async () => {
    const store = summaries(summary({}));
    const waiting = untilSessionBack(
      store,
      '@pat:example.org',
      'sign-in-1',
      new AbortController().signal
    );
    let outcome: string | undefined;
    waiting.then((value) => {
      outcome = value;
    });
    // Not shown ended yet: running as it was is not "back".
    await Promise.resolve();
    assert.equal(outcome, undefined);
    store.set(summary({ attention: 'loggedOut' }));
    await Promise.resolve();
    assert.equal(outcome, undefined);
    store.set(summary({}));
    assert.equal(await waiting, 'back');
    assert.equal(store.listening(), 0);
  });

  it('ends when the account, its sign-in or the manager goes', async () => {
    const removed = summaries(summary({ attention: 'loggedOut' }));
    const first = untilSessionBack(
      removed,
      '@pat:example.org',
      'sign-in-1',
      new AbortController().signal
    );
    removed.set(undefined);
    assert.equal(await first, 'gone');

    const replaced = summaries(summary({ attention: 'loggedOut' }));
    const second = untilSessionBack(
      replaced,
      '@pat:example.org',
      'sign-in-1',
      new AbortController().signal
    );
    replaced.set(summary({ signIn: 'sign-in-2' }));
    assert.equal(await second, 'gone');

    const stop = new AbortController();
    const third = untilSessionBack(
      summaries(summary({ attention: 'loggedOut' })),
      '@pat:example.org',
      'sign-in-1',
      stop.signal
    );
    stop.abort();
    assert.equal(await third, 'gone');
  });

  it('gives up when the account never shows the refusal', async () => {
    const store = summaries(summary({}));
    const outcome = await untilSessionBack(
      store,
      '@pat:example.org',
      'sign-in-1',
      new AbortController().signal,
      10
    );
    assert.equal(outcome, 'unshown');
    assert.equal(store.listening(), 0);
  });
});

describe('parked entries', () => {
  it('come back once, to the same sign-in, with nothing under way', () => {
    parkEntries('@pat:example.org', 'sign-in-1', [
      entry('a', { direct: { index: 0, loaded: 5, total: 10 }, retryAt: 99, issued: 1 }),
    ]);
    assert.deepEqual(takeParkedEntries('@sam:example.org', 'sign-in-1'), []);
    const back = takeParkedEntries('@pat:example.org', 'sign-in-1');
    assert.equal(back.length, 1);
    assert.equal(back[0].id, 'a');
    assert.equal(back[0].issued, 1, 'what the backend has stays had');
    assert.equal(back[0].direct, undefined);
    assert.equal(back[0].retryAt, undefined);
    assert.deepEqual(takeParkedEntries('@pat:example.org', 'sign-in-1'), []);
  });

  it('are forgotten when another sign-in of the account starts', () => {
    parkEntries('@pat:example.org', 'sign-in-1', [entry('b')]);
    assert.deepEqual(takeParkedEntries('@pat:example.org', 'sign-in-2'), []);
    assert.deepEqual(takeParkedEntries('@pat:example.org', 'sign-in-1'), []);
  });

  it('wait for the user once the same user signed in again', () => {
    parkEntries('@pat:example.org', 'sign-in-1', [entry('c'), entry('d', { status: 'withdrawn' })]);
    const again = summary({ signIn: 'sign-in-2', deviceId: 'NEW', slot: 'slot' });
    const stop = watchSignIns(
      () => [{ ...again, replacedSignIns: ['sign-in-1'] }],
      () => () => undefined
    );
    stop();
    const back = takeParkedEntries('@pat:example.org', 'sign-in-2');
    assert.deepEqual(
      back.map(({ id, status }) => [id, status]),
      [
        ['c', 'failed'],
        ['d', 'withdrawn'],
      ]
    );
  });
});
