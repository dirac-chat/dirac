import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendClient, type Transport } from '../../backend/client';
import { Replica } from '../../backend/replica';
import type { AccountSummary, Up } from '../../backend/protocol.gen';
import { tellInView } from './inView';

const ANN = '@ann:example.org';
const BEN = '@ben:example.org';
const summary = (account: string, phase: AccountSummary['phase'], signIn: string) =>
  ({ account, phase, signIn } as AccountSummary);

/** A page whose visibility and accounts the test sets, and the streams open. */
const setup = (state: DocumentVisibilityState, listed: AccountSummary[]) => {
  const sent: Up[] = [];
  const transport: Transport = {
    onMessage: () => undefined,
    send: (up) => sent.push(up),
    stage: () => Promise.reject(new Error('no files here')),
  };
  const listeners: (() => void)[] = [];
  const ofWindow = new Map<string, () => void>();
  const page = {
    visibilityState: state,
    addEventListener: (type: string, listener: () => void) => {
      if (type === 'visibilitychange') listeners.push(listener);
    },
    defaultView: {
      addEventListener: (type: string, listener: () => void) => ofWindow.set(type, listener),
    },
  };
  let now = listed;
  let changed = () => {};
  const accounts = {
    all: () => now,
    subscribe: (listener: () => void) => {
      changed = listener;
      return () => undefined;
    },
  };
  const replica = new Replica(new BackendClient(transport));
  tellInView(replica, accounts, page as unknown as Document);
  return {
    replica,
    sent,
    turn: (next: DocumentVisibilityState) => {
      page.visibilityState = next;
      listeners.forEach((tell) => tell());
    },
    /** The window closes or reloads (`pagehide`), or is back (`pageshow`). */
    tell: (type: string) => ofWindow.get(type)?.(),
    list: (next: AccountSummary[]) => {
      now = next;
      changed();
    },
    open: () => {
      const closed = sent.flatMap((up) => (up.t === 'unsub' ? [up.id] : []));
      return sent
        .flatMap((up) => (up.t === 'sub' ? [up] : []))
        .filter(({ id }) => !closed.includes(id))
        .map((up) => `${up.stream} ${up.account} ${up.signIn}`);
    },
  };
};

test('every running account knows for as long as the window can be seen', () => {
  const { open, turn, list, sent } = setup('visible', [
    summary(ANN, 'ready', 's1'),
    summary(BEN, 'restoring', 's2'),
  ]);
  // One that has not started is not made to.
  assert.deepEqual(open(), [`inView ${ANN} s1`]);
  list([summary(ANN, 'ready', 's1'), summary(BEN, 'ready', 's2')]);
  assert.deepEqual(open(), [`inView ${ANN} s1`, `inView ${BEN} s2`]);
  const before = sent.length;
  turn('visible');
  list([summary(ANN, 'ready', 's1'), summary(BEN, 'ready', 's2')]);
  assert.equal(sent.length, before, 'told once');
  turn('hidden');
  assert.deepEqual(open(), [], 'at once, not after a while');
  turn('visible');
  assert.deepEqual(open(), [`inView ${ANN} s1`, `inView ${BEN} s2`]);
});

test('a window that starts hidden is not seen, and a later sign-in is told anew', () => {
  const { open, turn, list, replica } = setup('hidden', [summary(ANN, 'ready', 's1')]);
  assert.deepEqual(open(), []);
  turn('visible');
  assert.deepEqual(open(), [`inView ${ANN} s1`]);
  replica.forgetSignIn(ANN, 's1');
  list([summary(ANN, 'ready', 's3')]);
  assert.deepEqual(open(), [`inView ${ANN} s3`]);
  list([]);
  assert.deepEqual(open(), []);
});

test('a window that closes is out of view, whatever its visibility says', () => {
  const { tell, open } = setup('visible', [summary(ANN, 'ready', 'a')]);
  assert.equal(open().length, 1);
  tell('pagehide');
  assert.deepEqual(open(), []);
  tell('pageshow');
  assert.equal(open().length, 1);
});
