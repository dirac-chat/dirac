import assert from 'node:assert/strict';
import test from 'node:test';
import type { Deliverable, Notification, RoomSummary } from '../../backend/protocol.gen';
import { messageNotices, type MessageNoticesIO } from './messageNotices';

const ROOM = '!harbor:example.org';

const message = (eventId: string, more: Partial<Notification> = {}): Notification =>
  ({
    roomId: ROOM,
    eventId,
    sender: '@ada:example.org',
    senderName: 'Ada',
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: eventId },
    text: eventId,
    sound: true,
    highlight: false,
    ...more,
  } as Notification);

const room = (more: Partial<RoomSummary> = {}): RoomSummary =>
  ({ roomId: ROOM, name: 'Harbor', membership: 'joined', ...more } as RoomSummary);

const settled = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 5);
  });

/** What tells the messages, with a screen and speakers that write down. */
const played = (more: Partial<MessageNoticesIO> = {}) => {
  const log: string[] = [];
  const state = {
    room: room() as RoomSummary | undefined,
    wants: { show: true, sound: true, content: true },
    may: {} as Deliverable | null,
  };
  const notices = messageNotices({
    room: () => state.room,
    wants: () => state.wants,
    inFront: () => false,
    ignores: () => false,
    canDeliver: async () => state.may,
    picture: async () => ({ picture: {} } as never),
    show: async ({ eventId }, _, body) => {
      log.push(`show ${body}`);
      return {
        say: (text) => log.push(`say ${text}`),
        close: () => log.push(`close ${eventId}`),
      };
    },
    play: async () => {
      log.push('play');
      return true;
    },
    claim: async (_, deliver) => {
      await deliver({}, () => undefined);
    },
    ledger: {
      hasDesktopDelivered: () => false,
      hasSoundDelivered: () => false,
      markDesktopDelivered: () => true,
      markSoundDelivered: () => true,
    },
    ...more,
  });
  return { notices, log, state };
};

test('a newer message takes the place of the last, and a read one goes', async (t) => {
  let now = 5000;
  t.mock.method(performance, 'now', () => now);
  const { notices, log, state } = played();
  notices.hear(message('one'));
  await settled();
  now += 1000;
  notices.hear(message('two'));
  await settled();
  assert.deepEqual(log, ['show Ada: one', 'play', 'show Ada: two', 'play', 'close one']);
  log.length = 0;
  // The room changed, and its message is news still.
  state.room = room();
  notices.roomsChanged();
  await settled();
  assert.deepEqual(log, []);
  state.may = null;
  state.room = room();
  notices.roomsChanged();
  await settled();
  assert.deepEqual(log, ['close two']);
});

test('a message of somebody who is ignored by now is not told', async () => {
  const { notices, log } = played({ ignores: (sender) => sender === message('one').sender });
  notices.hear(message('one'));
  await settled();
  assert.deepEqual(log, []);
});

test('messages that come together ring once', async (t) => {
  let now = 5000;
  t.mock.method(performance, 'now', () => now);
  const { notices, log } = played();
  notices.hear(message('one'));
  notices.hear(message('two'));
  await settled();
  now += 999;
  notices.hear(message('three'));
  await settled();
  assert.equal(log.filter((line) => line === 'play').length, 1);
  now += 1;
  notices.hear(message('four'));
  await settled();
  assert.equal(log.filter((line) => line === 'play').length, 2);
});

test('a message read while its picture came is not shown', async () => {
  const { notices, log, state } = played();
  state.may = null;
  notices.hear(message('one'));
  await settled();
  assert.deepEqual(log, []);
});

test('a room that is not listed yet is told of once it is', async () => {
  const { notices, log, state } = played();
  state.room = undefined;
  notices.hear(message('one'));
  await settled();
  state.room = room({ membership: 'invited' });
  notices.roomsChanged();
  await settled();
  assert.deepEqual(log, []);
  state.room = room();
  notices.roomsChanged();
  await settled();
  assert.deepEqual(log, ['show Ada: one', 'play']);
  // Not again with the next change.
  notices.roomsChanged();
  await settled();
  assert.equal(log.length, 2);
});

/** One whose message is read, as `read` hears it, while the browser is showing it. */
const readAsShown = async (read: (all: ReturnType<typeof played>) => void) => {
  let closed = false;
  const all = played({
    show: async () => {
      all.state.may = null;
      read(all);
      return {
        close: () => {
          closed = true;
        },
      };
    },
  });
  all.notices.hear(message('one'));
  await settled();
  return closed;
};

test('a message read here while the browser shows it goes again', async () => {
  const closed = await readAsShown(({ state }) => Object.assign(state, { room: room() }));
  assert.equal(closed, true);
});

test('a message read elsewhere while the browser shows it goes again', async () => {
  const closed = await readAsShown(({ notices }) =>
    notices.readElsewhere({ roomId: ROOM, eventId: 'one', seq: 6 })
  );
  assert.equal(closed, true);
});

test('read elsewhere counts for what came before it alone', async () => {
  const { notices, log } = played();
  notices.hear(message('one', { seq: 5 }));
  await settled();
  log.length = 0;
  notices.readElsewhere({ roomId: '!other:example.org', seq: 6 });
  notices.readElsewhere({ roomId: ROOM, through: 4, seq: 6 });
  notices.readElsewhere({ unreadRooms: [ROOM], through: 9, seq: 6 });
  assert.deepEqual(log, []);
  notices.readElsewhere({ roomId: ROOM, through: 5, seq: 6 });
  assert.deepEqual(log, ['close one']);
});

test('the switches hold for what is on the screen', async () => {
  const { notices, log, state } = played();
  notices.hear(message('one'));
  await settled();
  log.length = 0;
  state.wants = { show: true, sound: true, content: false };
  notices.settingsChanged();
  assert.deepEqual(log, ['say New message from Ada']);
  state.wants = { show: false, sound: true, content: true };
  notices.settingsChanged();
  assert.deepEqual(log.slice(1), ['close one']);
});

test('a message is told until the account goes, and never after', async () => {
  const { notices, log } = played();
  notices.hear(message('one'));
  await settled();
  notices.stop();
  notices.hear(message('two'));
  await settled();
  assert.deepEqual(log, ['show Ada: one', 'play', 'close one']);
});

test('one that an earlier page left goes if it was read, else with the next', async () => {
  const { notices, log, state } = played();
  const left = (name: string) => ({ close: () => log.push(`close ${name}`) });
  notices.adopt(ROOM, 'one', left('one'));
  await settled();
  assert.deepEqual(log, []);
  // Another one of a page that closed too: one is on the screen at a time.
  notices.adopt(ROOM, 'older', left('older'));
  assert.deepEqual(log, ['close older']);
  notices.hear(message('two'));
  await settled();
  assert.deepEqual(log.slice(1), ['show Ada: two', 'play', 'close one']);

  const second = played();
  second.state.may = null;
  second.notices.adopt(ROOM, 'one', { close: () => second.log.push('close one') });
  await settled();
  assert.deepEqual(second.log, ['close one']);
  assert.ok(state.room);
});
