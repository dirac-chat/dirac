import assert from 'node:assert/strict';
import test from 'node:test';
import { EventStatus, MatrixClient, MatrixEvent, MatrixEventEvent, Room } from 'matrix-js-sdk';
import { getMessageEditKey, sendMessageEdit, waitForMessageEditTarget } from './sendMessageEdit';

const roomId = '!room:test';
const usageClientFields = () => ({
  getHomeserverUrl: () => 'https://test',
  getUserId: () => '@me:test',
  store: { accountData: new Map() },
});
const message = () => {
  const event = new MatrixEvent({
    event_id: `~${roomId}:original`,
    room_id: roomId,
    sender: '@me:test',
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Original' },
  });
  event.setTxnId('original');
  event.setStatus(EventStatus.SENDING);
  return event;
};
const content = {
  msgtype: 'm.text',
  body: '* Revised',
  'm.new_content': { msgtype: 'm.text', body: 'Revised' },
  'm.relates_to': { rel_type: 'm.replace', event_id: `~${roomId}:original` },
};
const assertClean = (event: MatrixEvent) => {
  assert.equal(event.listenerCount(MatrixEventEvent.Status), 0);
  assert.equal(event.listenerCount(MatrixEventEvent.LocalEventIdReplaced), 0);
};

test('edit identity survives server ID assignment and remote event object replacement', () => {
  const event = message();
  const key = getMessageEditKey(event);
  event.replaceLocalEventId('$original');
  assert.equal(getMessageEditKey(event), key);
  const remote = new MatrixEvent({
    event_id: '$original',
    sender: '@me:test',
    unsigned: { transaction_id: 'original' },
  });
  assert.equal(getMessageEditKey(remote), key);
  assert.notEqual(getMessageEditKey(new MatrixEvent({ event_id: '$other' })), key);
});

test('saving immediately waits for the original server ID, without waiting for sync', async () => {
  const event = message();
  const sends: unknown[][] = [];
  const mx = {
    ...usageClientFields(),
    makeTxnId: () => 'edit',
    sendMessage: async (...args: unknown[]) => {
      sends.push(args);
      return { event_id: '$edit' };
    },
  } as unknown as MatrixClient;
  // No getPendingEvents: chronological rooms cannot use that SDK API.
  const room = { roomId } as Room;
  const pending = sendMessageEdit(mx, room, event, content, new AbortController().signal);
  await Promise.resolve();
  assert.equal(sends.length, 0);
  event.setStatus(EventStatus.SENT);
  assert.equal(sends.length, 0);
  event.replaceLocalEventId('$original');
  assert.deepEqual(await pending, { event_id: '$edit' });
  assert.deepEqual(sends, [
    [
      roomId,
      { ...content, 'm.relates_to': { rel_type: 'm.replace', event_id: '$original' } },
      'edit',
    ],
  ]);
  assert.equal(content['m.relates_to'].event_id, `~${roomId}:original`);
  assertClean(event);
});

test('remote echo arriving before the send response also releases the edit', async () => {
  const event = message();
  const pending = waitForMessageEditTarget(event, new AbortController().signal);
  event.handleRemoteEcho({ ...event.event, event_id: '$remote' });
  assert.equal(await pending, '$remote');
  assertClean(event);
});

[EventStatus.NOT_SENT, EventStatus.CANCELLED].forEach((status) => {
  test(`original becoming ${status} rejects the edit and cleans up`, async () => {
    const event = message();
    const pending = waitForMessageEditTarget(event, new AbortController().signal);
    event.setStatus(status);
    await assert.rejects(pending, /original message has not been sent/);
    assertClean(event);
  });
});

test('cancelling while waiting never sends the edit', async () => {
  const event = message();
  const controller = new AbortController();
  const pending = sendMessageEdit(
    {} as MatrixClient,
    { roomId } as Room,
    event,
    content,
    controller.signal
  );
  controller.abort();
  event.replaceLocalEventId('$original');
  await assert.rejects(pending, /cancelled/);
  assertClean(event);
});

test('cancelling after ID resolution but before send also prevents sending', async () => {
  const event = message();
  event.replaceLocalEventId('$original');
  const controller = new AbortController();
  const pending = sendMessageEdit(
    {} as MatrixClient,
    { roomId } as Room,
    event,
    content,
    controller.signal
  );
  controller.abort();
  await assert.rejects(pending, /cancelled/);
  assertClean(event);
});

test('a stalled original times out and releases listeners', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const event = message();
  const pending = waitForMessageEditTarget(event, new AbortController().signal);
  t.mock.timers.tick(30000);
  await assert.rejects(pending, /Still waiting/);
  assertClean(event);
});

test('a rejected edit removes its failed echo and the same draft can be retried', async () => {
  const event = message();
  event.replaceLocalEventId('$original');
  const failedEcho = new MatrixEvent({ event_id: `~${roomId}:edit` });
  failedEcho.setStatus(EventStatus.NOT_SENT);
  const error = new Error('Send failed');
  let attempts = 0;
  let cancelled = false;
  const mx = {
    ...usageClientFields(),
    makeTxnId: () => 'edit',
    sendMessage: async () => {
      attempts += 1;
      if (attempts === 1) throw error;
      return { event_id: '$edit' };
    },
    cancelPendingEvent: (echo: MatrixEvent) => {
      assert.equal(echo, failedEcho);
      cancelled = true;
    },
  } as unknown as MatrixClient;
  const room = { roomId, findEventById: () => failedEcho } as unknown as Room;
  const { signal } = new AbortController();
  await assert.rejects(sendMessageEdit(mx, room, event, content, signal), (e) => e === error);
  assert.equal(cancelled, true);
  assert.equal(content['m.new_content'].body, 'Revised');
  assert.deepEqual(await sendMessageEdit(mx, room, event, content, signal), { event_id: '$edit' });
});
