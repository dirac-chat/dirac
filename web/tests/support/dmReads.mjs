// A direct chat whose unread messages the homeserver has to count: encrypted,
// with messages no device can decrypt, read before by other clients that left
// receipts of every kind. What the suites on reading an open direct chat share
// (the browser's, the desktop app's and the Android app's).

import { setTimeout as sleep } from 'node:timers/promises';
import { device, eventually } from './homeserver.mjs';

const sealed = (root) => ({
  algorithm: 'm.megolm.v1.aes-sha2',
  ciphertext: 'AwgAEnACgAkLmt6qF84IK',
  device_id: 'ELSEWHERE',
  sender_key: 'c2VuZGVy',
  session_id: 'a-session-nobody-has',
  ...(root ? { 'm.relates_to': { rel_type: 'm.thread', event_id: root } } : {}),
});

/** Makes the chat between two accounts, the first of which reads it. */
export const directChat = async (homeserver, account, peer) => {
  const me = await device(homeserver, account);
  const friend = await device(homeserver, peer);
  const roomId = await friend.createRoom({
    invite: [me.userId],
    is_direct: true,
    preset: 'trusted_private_chat',
    initial_state: [
      {
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      },
    ],
  });
  await me.join(roomId);
  await me.setAccountData('m.direct', {
    ...(await me.getAccountData('m.direct').catch(() => ({}))),
    [friend.userId]: [roomId],
  });
  const write = (who = friend, root = undefined) =>
    who.sendEvent(roomId, 'm.room.encrypted', sealed(root));
  const receipt = (kind, eventId, body) =>
    me.post(
      `/rooms/${encodeURIComponent(roomId)}/receipt/${kind}/${encodeURIComponent(eventId)}`,
      body
    );
  let last;
  for (let index = 0; index < 30; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    last = await write(index % 3 === 0 ? me : friend);
  }
  const root = last;
  await receipt('m.read', await write(friend, root), { thread_id: root });
  for (let index = 0; index < 60; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    last = await write();
  }
  await receipt('m.read.private', last, {});
  await receipt('m.read', last, { thread_id: 'main' });
  await receipt('m.read', last, {});
  return { me, friend, roomId, write };
};

/**
 * What the friend's client is told of the account's reads in the room, from
 * now on: `readOf(eventId)` waits until the friend sees that message read.
 */
export const friendsView = async ({ me, friend, roomId }) => {
  const filter = encodeURIComponent(
    JSON.stringify({
      presence: { types: [] },
      room: { rooms: [roomId], timeline: { limit: 1 }, ephemeral: { types: ['m.receipt'] } },
    })
  );
  const read = new Set();
  let since;
  let open = true;
  const take = async (timeout) => {
    const answer = await friend.get(
      `/sync?filter=${filter}&timeout=${timeout}${
        since ? `&since=${encodeURIComponent(since)}` : ''
      }`
    );
    since = answer.next_batch;
    (answer.rooms?.join?.[roomId]?.ephemeral?.events ?? []).forEach((event) =>
      Object.entries(event.content ?? {}).forEach(([eventId, kinds]) => {
        if (kinds['m.read']?.[me.userId]) read.add(eventId);
      })
    );
  };
  await take(0);
  const run = (async () => {
    while (open) {
      // eslint-disable-next-line no-await-in-loop
      await take(1_000).catch(() => sleep(500));
    }
  })();
  return {
    readOf: (eventId, options) =>
      eventually(() => read.has(eventId), { every: 20, timeout: 15_000, ...options }).then(
        () => true,
        () => false
      ),
    close: async () => {
      open = false;
      await run;
    },
  };
};

/**
 * Has the friend write into the chat the app shows, one message after
 * another, and gives what went wrong: each must be seen read by the friend
 * within `within` of its sending, and leave nothing unread (`unread` tells
 * whether the app shows the chat as unread).
 */
export const readsWhileOpen = async (chat, { unread, within, rounds = 6 }) => {
  const view = await friendsView(chat);
  const faults = [];
  try {
    for (let round = 0; round < rounds; round += 1) {
      /* eslint-disable no-await-in-loop */
      const eventId = await chat.write();
      const sent = performance.now();
      const read = await view.readOf(eventId);
      const took = Math.round(performance.now() - sent);
      console.log(`round ${round}: read ${read ? `${took} ms after it was sent` : 'never'}`);
      if (!read) faults.push(`round ${round}: the open chat was not read`);
      else if (took > within) faults.push(`round ${round}: read only after ${took} ms`);
      await eventually(async () => !(await unread()), { timeout: 5_000 }).catch(() =>
        faults.push(`round ${round}: the open chat stays unread`)
      );
      /* eslint-enable no-await-in-loop */
    }
  } finally {
    await view.close();
  }
  return faults;
};
