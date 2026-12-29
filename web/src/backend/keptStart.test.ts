// What a page shows before its backend answers, read from the databases the
// backend's own code writes (`host-web/src/glue.js`), against fake-indexeddb.
import 'fake-indexeddb/auto';
import test, { before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { BackendClient, Transport } from './client';
import { readKeptStart, showKeptStart } from './keptStart';
import { Down, PROTOCOL_VERSION, Up } from './protocol.gen';
import { Replica } from './replica';

type Rows = Array<[string, string | null]>;
type Glue = {
  kvSet(key: string, value: string): Promise<void>;
  kvRemove(key: string): Promise<void>;
  deleteDatabases(base: string, keep: string[], only: boolean): Promise<void>;
  deletesSettled(): Promise<void>;
  firstScreenWrite(
    location: string,
    anew: boolean,
    stay: string[],
    head: string | null,
    rooms: Rows
  ): Promise<void>;
};
let glue: Glue;
before(async () => {
  glue = await import(new URL('../../../backend/host-web/src/glue.js', import.meta.url).href);
});

const ME = '@me:example.org';
const SLOT = 'abcdefgh01234567';
const AT = `dirac-${SLOT}:login1`;

const registry = (accounts: object[], lastActive: string | null = ME) =>
  glue.kvSet('registry', JSON.stringify({ accounts, last_active: lastActive }));
const entry = (more: object = {}) => ({ slot: SLOT, user_id: ME, label: null, ...more });
const head = (more: { protocol?: number; account?: object } = {}) =>
  JSON.stringify({
    protocol: more.protocol ?? PROTOCOL_VERSION,
    account: {
      account: ME,
      slot: SLOT,
      signIn: 's1',
      phase: 'ready',
      userId: ME,
      order: 0,
      sync: 'idle',
      unread: { notifications: 0, mentions: 0 },
      ...more.account,
    },
    session: { userId: ME, homeserver: 'https://example.org/', roomListLoaded: true },
    capabilities: [],
    spaces: [{ roomId: '!space:example.org', children: [] }],
    arranged: { 'in.cinny.spaces': null, 'chat.dirac.pinned_rooms': { rooms: ['!a:example.org'] } },
  });
const row = (roomId: string, name = roomId): Rows[number] => [
  roomId,
  JSON.stringify({ roomId, name }),
];
const keep = (
  location = AT,
  made = head(),
  rooms = [row('!a:example.org'), row('!b:example.org')]
) => glue.firstScreenWrite(location, true, [], made, rooms);
const databases = async () => (await indexedDB.databases()).map(({ name }) => name);

beforeEach(async () => {
  await Promise.all(
    (
      await databases()
    ).map(
      (name) =>
        new Promise((done) => {
          indexedDB.deleteDatabase(name as string).onsuccess = done;
        })
    )
  );
});

test('the list of the account that opens is read as it was written', async () => {
  await registry([entry({ label: 'Work', attempt: 's1' })]);
  await keep();
  await glue.firstScreenWrite(AT, false, [], head(), [
    ['!b:example.org', null],
    row('!c:example.org', 'Quay "7"'),
  ]);
  const start = await readKeptStart();
  assert.ok(start);
  assert.deepEqual(
    start.kept[0].rooms.map(({ roomId, name }) => [roomId, name]),
    [
      ['!a:example.org', '!a:example.org'],
      ['!c:example.org', 'Quay "7"'],
    ]
  );
  assert.equal(start.lastActive, ME);
  assert.equal(start.accounts[0].label, 'Work');
});

test('nothing is read of an account whose list may not be shown', async () => {
  const none = async (what: string) => assert.equal(await readKeptStart(), undefined, what);

  await none('no database at all');
  assert.deepEqual(await databases(), [], 'none is made by looking');

  await registry([entry()]);
  await none('nothing kept');
  await keep(AT, head({ protocol: PROTOCOL_VERSION - 1 }));
  await none('kept by another version of the protocol');
  await keep();
  assert.ok(await readKeptStart(), 'kept as it should be');

  await registry([entry({ cleanup: { op: 'signOut', ends: 'removed' } })]);
  await none('a sign-out under way');
  await registry([]);
  await none('signed out');
  await registry([entry({ user_id: '@other:example.org' })]);
  await none('another user on the slot since');
  await registry([entry({ attempt: 's2' })]);
  await none('another sign-in on the slot since');
  await registry([entry({ slot: 'zzzzzzzz01234567' })]);
  await none('another slot');

  await registry([entry()]);
  await glue.kvSet(`clearing/${SLOT}`, '1');
  await none('a clear of the cache under way');
  await glue.kvRemove(`clearing/${SLOT}`);

  await keep(AT, head(), []);
  await none('no rooms');
  await keep();
  assert.ok(await readKeptStart());
  await glue.deleteDatabases(AT, [], true);
  await none("the login's stores deleted");
  assert.ok(!(await databases()).some((name) => name?.includes('first-screen')));
});

test('a record made anew keeps the rows it is told to, and no other', async () => {
  await registry([entry()]);
  await keep(AT, head(), [row('!a:example.org'), row('!b:example.org'), row('!c:example.org')]);
  await glue.firstScreenWrite(AT, true, ['!b:example.org'], head(), [row('!d:example.org')]);
  const start = await readKeptStart();
  assert.deepEqual(start?.kept[0].rooms.map(({ roomId }) => roomId).sort(), [
    '!b:example.org',
    '!d:example.org',
  ]);
  await glue.deleteDatabases(AT, [], true);
});

test('rows of another version of the protocol do not stay under a new head', async () => {
  await registry([entry()]);
  await keep(AT, head({ protocol: PROTOCOL_VERSION - 1 }), [row('!a:example.org')]);
  await glue.firstScreenWrite(AT, true, ['!a:example.org'], head(), [row('!b:example.org')]);
  const start = await readKeptStart();
  assert.deepEqual(
    start?.kept[0].rooms.map(({ roomId }) => roomId),
    ['!b:example.org']
  );
  await glue.deleteDatabases(AT, [], true);
});

test('a deletion takes a record with it that is just being made', async () => {
  // Nothing of it is there yet, and nobody waits for the write.
  const write = glue.firstScreenWrite(AT, true, [], head(), [['!a:example.org', '{}']]);
  await glue.deleteDatabases(AT, [], true);
  await write;
  assert.ok(!(await databases()).some((name) => name?.includes('first-screen')));

  // The worker's lock is let go only once such a write is through.
  let through = false;
  glue.firstScreenWrite(AT, true, [], head(), []).then(() => {
    through = true;
  });
  await glue.deletesSettled();
  assert.ok(through);
});

test('another account without a list is there as one that starts', async () => {
  const other = { slot: 'zzzzzzzz01234567', user_id: '@two:example.org', label: null };
  await registry([other, entry()]);
  await keep();
  const start = await readKeptStart();
  assert.deepEqual(
    start?.accounts.map(({ account, phase, order }) => [account, phase, order]),
    [
      ['@two:example.org', 'restoring', 0],
      [ME, 'ready', 1],
    ]
  );
  assert.equal(start?.kept.length, 1);

  await registry([other, entry()], '@two:example.org');
  assert.equal(await readKeptStart(), undefined, 'the one that opens has none');
});

class FakeTransport implements Transport {
  readonly sent: Up[] = [];

  onMessage!: (down: Down) => void;

  send(up: Up) {
    this.sent.push(up);
  }

  // eslint-disable-next-line class-methods-use-this
  stage(): Promise<never> {
    return Promise.reject(new Error('no files'));
  }

  sub(stream: string): number {
    const up = this.sent.find((each) => each.t === 'sub' && each.stream === stream);
    assert.ok(up && up.t === 'sub', `${stream} was asked for`);
    return up.id;
  }
}

test("the kept rows show as unproven until the backend's own replace them in place", async () => {
  await registry([entry()]);
  await keep();
  const start = await readKeptStart();
  assert.ok(start);
  const transport = new FakeTransport();
  const replica = new Replica(new BackendClient(transport), { schedule: (run) => run() });
  assert.ok(showKeptStart(replica, start));

  const rooms = replica.store('rooms', {}, ME, 's1');
  assert.equal(rooms.status, 'refreshing');
  assert.equal(rooms.size, 2);
  assert.equal(replica.store('accounts', {}, undefined, undefined).status, 'refreshing');
  const pinned = { type: 'chat.dirac.pinned_rooms' };
  assert.deepEqual(replica.store('accountData', pinned, ME, 's1').get(), {
    rooms: ['!a:example.org'],
  });

  replica.retain(rooms);
  assert.equal(rooms.status, 'refreshing', 'still, while the backend is asked');
  const sizes: number[] = [];
  rooms.subscribe(() => sizes.push(rooms.size));
  const data = ['!b:example.org', '!c:example.org', '!d:example.org'].map((roomId) => ({ roomId }));
  transport.onMessage({ t: 'snap', sub: transport.sub('rooms'), seq: 0, data });
  assert.equal(rooms.status, 'ready');
  assert.deepEqual(
    rooms.all().map(({ roomId }) => roomId),
    ['!b:example.org', '!c:example.org', '!d:example.org']
  );
  assert.deepEqual(sizes, [3], 'in one step, never empty between');
  const spaces = replica.store('spaces', {}, ME, 's1');
  assert.equal(replica.show('rooms', {}, ME, 's1', []), false, 'never over what the backend said');
  assert.equal(spaces.size, 1);
  replica.close();
});
