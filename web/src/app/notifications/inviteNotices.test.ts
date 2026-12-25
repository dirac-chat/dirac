import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomSummary } from '../../backend/protocol.gen';
import { InviteMemory, inviteNotices, invitesBody } from './inviteNotices';

/** Follows a list; `others` are rooms another tab told of already, at any time. */
const list = (t: test.TestContext, invited: string[], complete = true, others: string[] = []) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.tick(1);
  const memory: InviteMemory = { gone: new Map() };
  const told: string[][] = [];
  const wents: number[] = [];
  let over = 0;
  let rooms = invited.map((roomId) => ({ roomId, membership: 'invited' }));
  let whole = complete;
  const begin = () => {
    const follow = inviteNotices({
      rooms: () => rooms as RoomSummary[],
      complete: () => whole,
      memory,
      claim: (roomId, wentAt, take) => {
        wents.push(wentAt);
        if (!others.includes(roomId)) take();
      },
      tell: (roomIds) => told.push(roomIds),
      over: () => {
        over += 1;
      },
    });
    follow.changed();
    return follow;
  };
  let follow = begin();
  const set = (next: string[], joined: string[] = []) => {
    rooms = [
      ...next.map((roomId) => ({ roomId, membership: 'invited' })),
      ...joined.map((roomId) => ({ roomId, membership: 'joined' })),
    ];
    follow.changed();
  };
  const wait = () => t.mock.timers.tick(50);
  return {
    told,
    wents,
    over: () => over,
    set,
    wait,
    now(next: string[], joined?: string[]) {
      set(next, joined);
      wait();
    },
    interrupted(on: boolean) {
      whole = !on;
      follow.changed();
    },
    again() {
      follow.stop();
      follow = begin();
    },
  };
};

test('tells what arrives, and not what the first whole list has', (t) => {
  const { told, now, interrupted } = list(t, ['!old'], false);
  now(['!old', '!also-old']);
  interrupted(false);
  assert.deepEqual(told, []);
  now(['!old', '!also-old', '!new']);
  assert.deepEqual(told, [['!new']]);
  // As many as before, and another one all the same.
  now(['!old', '!also-old', '!other'], ['!new']);
  assert.deepEqual(told, [['!new'], ['!other']]);
});

test('tells what came while the list was interrupted, or followed anew', (t) => {
  const { told, now, wait, interrupted, again } = list(t, ['!old']);
  interrupted(true);
  now(['!old', '!meanwhile']);
  assert.deepEqual(told, []);
  interrupted(false);
  wait();
  assert.deepEqual(told, [['!meanwhile']]);
  again();
  wait();
  assert.equal(told.length, 1, 'nothing twice');
});

test('one a list that starts again has late is no news, one that went and came is', (t) => {
  const { told, wents, now, interrupted } = list(t, ['!old']);
  interrupted(true);
  now([]);
  interrupted(false);
  now(['!old']);
  assert.deepEqual(told, []);
  now([]);
  now(['!old']);
  assert.deepEqual(told, [['!old']]);
  assert.ok(wents[0] > 0, 'another tab may have told of it before that');
});

test('those that come together are told together, and one that goes at once is not', (t) => {
  const { told, set, wait, over } = list(t, []);
  set(['!b']);
  set(['!b', '!a', '!gone']);
  set(['!b', '!a']);
  wait();
  assert.deepEqual(told, [['!a', '!b']]);
  set(['!a']);
  assert.equal(over(), 0);
  set([]);
  assert.equal(over(), 1);
});

test('what another tab tells of is left to it', (t) => {
  const { told, now } = list(t, [], true, ['!theirs']);
  now(['!theirs', '!ours']);
  assert.deepEqual(told, [['!ours']]);
});

test('one is an invitation request, more are requests', () => {
  assert.equal(invitesBody(1), 'You have 1 new invitation request.');
  assert.equal(invitesBody(2), 'You have 2 new invitation requests.');
});
