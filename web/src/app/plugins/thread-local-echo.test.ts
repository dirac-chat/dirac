// Runs the real SDK Room/Thread models: no homeserver is involved, so the
// thread-root fetch the SDK attempts on thread creation fails and is logged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createClient,
  Room,
  MatrixEvent,
  EventStatus,
  Thread,
  FeatureSupport,
  THREAD_RELATION_TYPE,
  RoomEvent,
} from 'matrix-js-sdk';
import { startThreadLocalEcho, getThreadReplyCount } from './thread-local-echo';

const ROOM = '!r:x';
const tick = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
const ME = '@me:x';

const setup = (withFix: boolean) => {
  Thread.setServerSideSupport(FeatureSupport.Stable);
  const mx = createClient({
    baseUrl: 'http://localhost:1',
    userId: ME,
    accessToken: 't',
    deviceId: 'D',
  });
  // What `startClient` + sync would set up: thread support, and the client
  // re-emitting room events (which appends the room to their arguments).
  const internals = mx as unknown as {
    supportsThreads: () => boolean;
    reEmitter: { reEmit: (source: Room, events: RoomEvent[]) => void };
  };
  internals.supportsThreads = () => true;
  const room = new Room(ROOM, mx, ME);
  mx.store.storeRoom(room);
  internals.reEmitter.reEmit(room, [RoomEvent.LocalEchoUpdated, RoomEvent.Timeline]);
  const root = new MatrixEvent({
    event_id: '$root',
    type: 'm.room.message',
    sender: ME,
    room_id: ROOM,
    origin_server_ts: 1,
    content: { body: 'root' },
  });
  room.addLiveEvents([root], { addToState: false });
  const thread = room.createThread('$root', root, [], false);
  thread.initialEventsFetched = true;
  if (withFix) startThreadLocalEcho(mx);
  return { mx, room, thread };
};

const makeEcho = (thread: Thread, txn: string) => {
  const ev = new MatrixEvent({
    event_id: `~${ROOM}:${txn}`,
    type: 'm.room.message',
    sender: ME,
    room_id: ROOM,
    origin_server_ts: Date.now(),
    content: {
      body: 'hi',
      'm.relates_to': { rel_type: THREAD_RELATION_TYPE.name, event_id: '$root' },
    },
  });
  ev.setThread(thread);
  ev.setTxnId(txn);
  ev.setStatus(EventStatus.SENDING);
  return ev;
};

[false, true].forEach((withFix) => {
  test(`pending thread reply ${withFix ? 'with' : 'without'} fix`, async () => {
    const { room, thread } = setup(withFix);
    const before = thread.length;
    const echo = makeEcho(thread, 't1');
    room.addPendingEvent(echo, 't1');
    await tick();
    const inThread = !!thread.timelineSet.findEventById(echo.getId() ?? '');
    if (!withFix) {
      assert.equal(inThread, false);
      return;
    }
    assert.equal(inThread, true);
    assert.equal(getThreadReplyCount(thread), before + 1);

    room.updatePendingEvent(echo, EventStatus.SENT, '$real');
    assert.ok(thread.timelineSet.findEventById('$real'));
    assert.equal(getThreadReplyCount(thread), before + 1);

    const remote = new MatrixEvent({
      event_id: '$real',
      type: 'm.room.message',
      sender: ME,
      room_id: ROOM,
      origin_server_ts: Date.now(),
      content: echo.getContent(),
      unsigned: { transaction_id: 't1' },
    });
    await room.addLiveEvents([remote], { addToState: false });
    await tick();
    const occurrences = thread.events.filter((e) => e.getId() === '$real').length;
    assert.equal(occurrences, 1, 'no duplicate');
    assert.equal(echo.status, null);
    assert.equal(getThreadReplyCount(thread), before + 1);
    assert.equal(thread.length, before + 1);
  });
});

test('cancelled echo is removed and uncounted', async () => {
  const { room, thread } = setup(true);
  const before = thread.length;
  const echo = makeEcho(thread, 't2');
  room.addPendingEvent(echo, 't2');
  room.updatePendingEvent(echo, EventStatus.NOT_SENT);
  room.updatePendingEvent(echo, EventStatus.CANCELLED);
  await tick();
  assert.equal(thread.events.includes(echo), false);
  assert.equal(thread.length, before);
  assert.equal(getThreadReplyCount(thread), before);
});

test('remote echo before SENT response', async () => {
  const { room, thread } = setup(true);
  const before = thread.length;
  const echo = makeEcho(thread, 't3');
  room.addPendingEvent(echo, 't3');
  const remote = new MatrixEvent({
    event_id: '$r3',
    type: 'm.room.message',
    sender: ME,
    room_id: ROOM,
    origin_server_ts: Date.now(),
    content: echo.getContent(),
    unsigned: { transaction_id: 't3' },
  });
  await room.addLiveEvents([remote], { addToState: false });
  room.updatePendingEvent(echo, EventStatus.SENT, '$r3');
  await tick();
  assert.equal(thread.events.filter((e) => e.getId() === '$r3').length, 1);
  assert.equal(getThreadReplyCount(thread), before + 1);
});

test('uninitialized thread falls back to SDK behavior', async () => {
  const { room, thread } = setup(true);
  thread.initialEventsFetched = false;
  const echo = makeEcho(thread, 't4');
  room.addPendingEvent(echo, 't4');
  assert.equal(thread.events.includes(echo), false);
});
