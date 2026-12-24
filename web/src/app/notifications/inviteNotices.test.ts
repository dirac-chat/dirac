import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomSummary } from '../../backend/protocol.gen';
import { inviteNotices, invitesBody } from './inviteNotices';

const list = (t: test.TestContext, invited: string[]) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const told: string[][] = [];
  let over = 0;
  let rooms = invited;
  let complete = true;
  const follow = inviteNotices({
    rooms: () => rooms.map((roomId) => ({ roomId, membership: 'invited' } as RoomSummary)),
    complete: () => complete,
    tell: (roomIds) => told.push(roomIds),
    over: () => {
      over += 1;
    },
  });
  follow.changed();
  return {
    told,
    over: () => over,
    now(next: string[], whole = true) {
      rooms = next;
      complete = whole;
      follow.changed();
      t.mock.timers.tick(50);
    },
    follow,
    set: (next: string[]) => {
      rooms = next;
      follow.changed();
    },
    wait: () => t.mock.timers.tick(50),
  };
};

test('tells what arrives, and not what was there or what the list still brings', (t) => {
  const { told, now } = list(t, ['!old']);
  now(['!old', '!also-old'], false);
  now(['!old', '!also-old']);
  assert.deepEqual(told, []);
  now(['!old', '!also-old', '!new']);
  assert.deepEqual(told, [['!new']]);
  // As many as before, and another one all the same.
  now(['!old', '!also-old', '!other']);
  assert.deepEqual(told, [['!new'], ['!other']]);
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

test('one is an invitation request, more are requests', () => {
  assert.equal(invitesBody(1), 'You have 1 new invitation request.');
  assert.equal(invitesBody(2), 'You have 2 new invitation requests.');
});
