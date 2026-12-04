import test from 'node:test';
import assert from 'node:assert/strict';
import { WebTransport } from './webTransport';
import type { AccountSummary, Down, Up } from './protocol.gen';

/** Stands in for the browser's shared workers, keeping what each is sent. */
class FakeSharedWorker {
  static made = new Map<string, FakeSharedWorker>();

  port: { sent: unknown[]; onmessage: ((event: { data: unknown }) => void) | null } & {
    postMessage(message: unknown): void;
    close(): void;
  };

  onerror: (() => void) | null = null;

  constructor(_url: URL, options: { name: string }) {
    const sent: unknown[] = [];
    this.port = {
      sent,
      onmessage: null,
      postMessage: (message) => sent.push(message),
      close: () => undefined,
    };
    FakeSharedWorker.made.set(options.name, this);
  }
}
Object.assign(globalThis, { SharedWorker: FakeSharedWorker });

const row = (summary: Partial<AccountSummary>): AccountSummary =>
  ({
    sync: 'idle',
    order: 0,
    unread: { notifications: 0, highlights: 0, rooms: 0 },
    ...summary,
  } as AccountSummary);

const ME = '@me:example.org';
/** The account's own slot. */
const retained = row({ account: ME, slot: 'one', phase: 'ready', userId: ME });
/** A slot whose login switched to it: blank, but its worker still names the user. */
const leftover = row({ account: 'pending:two', slot: 'two', phase: 'pending', userId: ME });

const hubSays = (message: Down) => {
  const hub = FakeSharedWorker.made.get('dirac-hub');
  assert.ok(hub?.port.onmessage, 'the transport talks to the hub');
  hub.port.onmessage({ data: message });
};

const logout: Up = { t: 'req', id: 7, method: 'auth.logout', params: {}, account: ME };

const sentTo = (worker: string) =>
  (FakeSharedWorker.made.get(worker)?.port.sent ?? []).filter(
    (m) => (m as { t?: string }).t === 'req'
  );

(
  [
    ['the account first', [retained, leftover]],
    ['the leftover first', [leftover, retained]],
  ] as const
).forEach(([name, rows]) => {
  test(`a request for a user goes to the account's own slot, ${name}`, () => {
    FakeSharedWorker.made.clear();
    const transport = new WebTransport();
    hubSays({ t: 'snap', sub: 0, data: [...rows] } as Down);
    transport.send(logout);
    assert.deepEqual(sentTo('dirac-account-one'), [logout]);
    assert.deepEqual(sentTo('dirac-account-two'), []);
  });

  test(`a request for a user goes to the account's own slot, ${name}, in diffs`, () => {
    FakeSharedWorker.made.clear();
    const transport = new WebTransport();
    hubSays({ t: 'snap', sub: 0, data: [] } as Down);
    rows.forEach((value) => hubSays({ t: 'diff', sub: 0, ops: [{ op: 'upsert', value }] } as Down));
    transport.send(logout);
    assert.deepEqual(sentTo('dirac-account-one'), [logout]);
    assert.deepEqual(sentTo('dirac-account-two'), []);
  });
});

test('a tab that lets go of the workers during a call releases its hold', () => {
  FakeSharedWorker.made.clear();
  const transport = new WebTransport();
  transport.hold(true);
  transport.close();
  const holds = (FakeSharedWorker.made.get('dirac-hub')?.port.sent ?? [])
    .map((m) => (m as { t?: string }).t)
    .filter((t) => t === 'hold' || t === 'release');
  assert.deepEqual(holds, ['hold', 'release']);
});

test('a request given up before the accounts are known is never sent', () => {
  FakeSharedWorker.made.clear();
  const transport = new WebTransport();
  const heard: Down[] = [];
  transport.onMessage = (down) => heard.push(down);
  transport.send(logout);
  transport.forget(logout.id);
  hubSays({ t: 'snap', sub: 0, data: [retained] } as Down);
  assert.deepEqual(sentTo('dirac-account-one'), []);
  assert.deepEqual(heard, []);
});

test('a tab that lets go settles what waited for the accounts to be known', () => {
  FakeSharedWorker.made.clear();
  const transport = new WebTransport();
  const heard: Down[] = [];
  transport.onMessage = (down) => heard.push(down);
  transport.send(logout);
  transport.close();
  assert.deepEqual(
    heard.map((down) => (down.t === 'res' ? [down.id, down.ok] : down.t)),
    [[logout.id, false]]
  );
});
