import test from 'node:test';
import assert from 'node:assert/strict';
import type { UserRecency } from '../../../../backend/protocol.gen';
import { mentionRecency, orderMentions } from './mentionOrder';

type User = { userId: string; name: string };

const user = (localpart: string, name: string): User => ({
  userId: `@${localpart}:example.org`,
  name,
});

const ids = (users: User[]) => users.map((u) => u.userId);

const order = (users: User[], query: string, recency: UserRecency[]) =>
  ids(
    orderMentions(
      users,
      query,
      mentionRecency(recency),
      (u) => u.userId,
      (u) => [u.name, u.userId.slice(1, u.userId.indexOf(':'))]
    )
  );

const aaron = user('aaron', 'Aaron');
const abby = user('abby', 'Abby');
const zed = user('zed', 'Zed Abernathy');
const me = user('me', 'Me');

test('a user who never spoke loses to a recent speaker who matches as well', () => {
  // Aaron is first by name and never said anything; Abby spoke.
  assert.deepEqual(order([aaron, abby], 'a', [{ userId: abby.userId, spoke: 500 }]), [
    abby.userId,
    aaron.userId,
  ]);
});

test('a sent mention outranks an older speaker', () => {
  const recency = [
    { userId: aaron.userId, spoke: 100 },
    { userId: abby.userId, mentioned: 200 },
  ];
  assert.deepEqual(order([aaron, abby], 'a', recency), [abby.userId, aaron.userId]);
});

test('the later of speaking and being mentioned counts', () => {
  const recency = [
    { userId: aaron.userId, spoke: 300, mentioned: 50 },
    { userId: abby.userId, spoke: 100, mentioned: 200 },
  ];
  assert.deepEqual(order([abby, aaron], '', recency), [aaron.userId, abby.userId]);
});

test('a name that starts with the text comes before any other match, recent or not', () => {
  // "Zed Abernathy" holds "ab" inside the name only.
  const recency = [{ userId: zed.userId, spoke: 900 }];
  assert.deepEqual(order([zed, abby], 'ab', recency), [abby.userId, zed.userId]);
});

test('case and accents do not matter to the start of a name', () => {
  const zoe = user('zoe', 'Zoë');
  const other = user('other', 'Big Zoe');
  assert.deepEqual(order([other, zoe], 'ZOE', [{ userId: other.userId, spoke: 9 }]), [
    zoe.userId,
    other.userId,
  ]);
});

test('without text there is one group, newest first', () => {
  const recency = [
    { userId: zed.userId, spoke: 10 },
    { userId: abby.userId, mentioned: 20 },
  ];
  assert.deepEqual(order([aaron, abby, me, zed], '', recency), [
    abby.userId,
    zed.userId,
    aaron.userId,
    me.userId,
  ]);
});

test('users with no recency keep the order they came in, after the rest', () => {
  // The account itself has none: it keeps its place among them.
  assert.deepEqual(order([me, aaron, zed, abby], '', [{ userId: abby.userId, spoke: 1 }]), [
    abby.userId,
    me.userId,
    aaron.userId,
    zed.userId,
  ]);
});

test('a completion accepted and not sent changes nothing: only the stored record orders', () => {
  // The order is a function of the users, the text and the record the
  // backend keeps of sent events; nothing the composer does is an input.
  const recency = [{ userId: abby.userId, spoke: 40 }];
  const before = order([aaron, abby], 'a', recency);
  // Aaron was taken as a completion, deleted, and something else sent: the
  // backend's record is what it was.
  assert.deepEqual(order([aaron, abby], 'a', recency), before);
  assert.deepEqual(before, [abby.userId, aaron.userId]);
});

test('the order after a restart is the order before it', () => {
  // A restart reads the same record back from the store, as JSON.
  const recency: UserRecency[] = [
    { userId: aaron.userId, spoke: 30 },
    { userId: abby.userId, mentioned: 60 },
  ];
  const restarted = JSON.parse(JSON.stringify(recency)) as UserRecency[];
  assert.deepEqual(
    order([aaron, abby, zed], '', restarted),
    order([aaron, abby, zed], '', recency)
  );
});
