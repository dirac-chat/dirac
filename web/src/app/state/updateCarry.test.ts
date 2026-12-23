import { createStore } from 'jotai';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Descendant } from 'slate';
import {
  carriedEditIn,
  carriedPositionIn,
  carryOverAndRestart,
  collectCarry,
  onUpdateReload,
  restoreCarry,
  takeCarriedEditText,
  takeCarriedPosition,
} from './updateCarry';
import {
  draftKey,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
} from './room/roomInputDrafts';

const paragraph = (text: string): Descendant[] => [
  { type: 'paragraph', children: [{ text }] } as unknown as Descendant,
];

test('an update reload carries the composer on screen and the parked drafts, and nothing stale', () => {
  const account = '@avery:example.org';
  const open = draftKey(account, '!design:example.org', undefined, 'sign-in-1');
  const parked = draftKey(account, '!general:example.org', '$thread', 'sign-in-1');
  const before = createStore();
  before.set(roomIdToMsgDraftAtomFamily(parked), paragraph('Back to this later'));
  before.set(roomIdToReplyDraftAtomFamily(parked), { eventId: '$answered', body: 'Question?' });
  const stop = onUpdateReload(() => [
    { draft: { key: open, text: paragraph('Half a sentence') } },
    undefined,
  ]);
  const carry = collectCarry(before, 1_000);
  stop();
  // Through session storage, as the reload takes it.
  const read = JSON.parse(JSON.stringify(carry));

  const after = createStore();
  assert.equal(restoreCarry(after, read, 1_500), 2);
  assert.deepEqual(after.get(roomIdToMsgDraftAtomFamily(open)), paragraph('Half a sentence'));
  assert.deepEqual(after.get(roomIdToMsgDraftAtomFamily(parked)), paragraph('Back to this later'));
  assert.equal(after.get(roomIdToReplyDraftAtomFamily(parked))?.eventId, '$answered');

  // A carry left by some earlier load is not put back.
  const later = createStore();
  assert.equal(restoreCarry(later, read, 1_000 + 61_000), 0);
  assert.deepEqual(later.get(roomIdToMsgDraftAtomFamily(open)), []);
  assert.equal(collectCarry(createStore()).drafts.length >= 0, true);
});

test('a restart of the app hands the carry to the app, and only a reload keeps it in the tab', async (t) => {
  const window = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (window) Object.defineProperty(globalThis, 'window', window);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const asked: [string, { carry: string }][] = [];
  const kept: string[] = [];
  let reloads = 0;
  let refuse: (error: Error) => void = () => undefined;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      sessionStorage: { setItem: (_key: string, value: string) => kept.push(value) },
      location: {
        reload: () => {
          reloads += 1;
        },
      },
      __TAURI_INTERNALS__: {
        invoke: (command: string, args: { carry: string }) => {
          asked.push([command, args]);
          return new Promise((_resolve, reject) => {
            refuse = reject;
          });
        },
      },
    },
  });
  await carryOverAndRestart(true);
  assert.equal(asked.length, 1);
  const [command, { carry }] = asked[0];
  assert.equal(command, 'plugin:dirac-host-tauri|restart');
  assert.ok(Array.isArray(JSON.parse(carry).drafts));
  assert.deepEqual([kept, reloads], [[], 0]);
  // The app cannot restart: the page reloads, and its tab keeps the carry.
  refuse(new Error('no'));
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.deepEqual([kept, reloads], [[carry], 1]);
});

test('an update reload reopens an edit and the reading position once, and only in their room', () => {
  const account = '@avery:example.org';
  const room = '!design:example.org';
  const stopEdit = onUpdateReload(() => ({
    edit: { account, roomId: room, eventId: '$typo', text: paragraph('Fixed it') },
  }));
  const stopPosition = onUpdateReload(() => ({
    position: { account, roomId: room, eventId: '$older', top: 120 },
  }));
  const carry = JSON.parse(JSON.stringify(collectCarry(createStore(), Date.now())));
  stopEdit();
  stopPosition();

  restoreCarry(createStore(), carry);
  assert.equal(carriedEditIn(account, '!other:example.org'), undefined);
  assert.equal(carriedEditIn(account, room), '$typo');
  assert.equal(takeCarriedEditText(account, room, '$another'), undefined);
  assert.deepEqual(takeCarriedEditText(account, room, '$typo'), paragraph('Fixed it'));
  assert.equal(carriedEditIn(account, room), undefined);

  assert.equal(carriedPositionIn('@blake:example.org', room), undefined);
  assert.equal(carriedPositionIn(account, room), '$older');
  assert.equal(takeCarriedPosition(account, room, '$older'), 120);
  assert.equal(carriedPositionIn(account, room), undefined);
});
