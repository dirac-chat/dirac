/* eslint-disable no-restricted-syntax */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { createClient, MatrixEvent, Room, EventType } from 'matrix-js-sdk';
import { getLocalNotifications, refreshLocalNotifications } from '../src/app/notifications/local';
import { getDefaultNotificationSettings } from '../src/app/notifications/policy';

// Run the actual request hook body with controlled hook lifetimes and async I/O.
// Rendering is covered by the browser harness; this isolates the cross-surface race.
const source = readFileSync(
  new URL('../src/app/pages/client/inbox/Notifications.tsx', import.meta.url),
  'utf8'
);
const hookSource = source.slice(
  source.indexOf('const useNotificationTimeline = ('),
  source.indexOf('type RoomNotificationsGroupProps')
);
const compiled = ts.transpileModule(`${hookSource}\nreturn useNotificationTimeline;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

for (const stage of ['http', 'decrypt']) {
  for (const action of ['settings', 'directs', 'unmount']) {
    test(`pending inbox ${stage} uses current policy or cancels after ${action}`, async () => {
      const me = '@me:local';
      const mx = createClient({ baseUrl: 'https://example.invalid', userId: me });
      const room = new Room('!room:local', mx, me);
      mx.store.storeRoom(room);
      room.updateMyMembership('join' as Parameters<Room['updateMyMembership']>[0]);
      const event = new MatrixEvent({
        event_id: '$event',
        room_id: room.roomId,
        sender: '@other:local',
        type: EventType.RoomMessage,
        content: { msgtype: 'm.text', body: 'hello' },
      });
      await room.addLiveEvents([event], { addToState: false });
      mx.getPushActionsForEvent = () => ({ notify: true, tweaks: {} });
      let settings = getDefaultNotificationSettings();
      let directRooms = new Set([room.roomId]);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const response = {
        notifications: [{ read: false, room_id: room.roomId, event: event.event }],
      };
      mx.http.authedRequest = (async () => {
        if (stage === 'http') await gate;
        return response;
      }) as typeof mx.http.authedRequest;
      mx.decryptEventIfNeeded = async () => {
        if (stage === 'decrypt') await gate;
      };
      let hookIndex = 0;
      const refs: { current: unknown }[] = [];
      const cleanups: (() => void)[] = [];
      let firstRender = true;
      let pageWrites = 0;
      const dependencies = {
        useMatrixClient: () => mx,
        useNotificationSettings: () => settings,
        useAtomValue: (atom: string) => (atom === 'directs' ? directRooms : [room.roomId]),
        allRoomsAtom: 'rooms',
        mDirectAtom: 'directs',
        useRoomsNotificationPreferencesContext: () => ({}),
        getLocalNotifications,
        useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
        useState: () => [
          {},
          () => {
            pageWrites += 1;
          },
        ],
        useRef: (value: unknown) => {
          const index = hookIndex;
          hookIndex += 1;
          refs[index] ??= { current: value };
          return refs[index];
        },
        useEffect: (effect: () => () => void) => {
          if (firstRender) cleanups.push(effect());
        },
        useCallback: (callback: unknown) => callback,
        useMemo: () => ({ groups: [] }),
        Method: { Get: 'GET' },
        refreshLocalNotifications,
      };
      // eslint-disable-next-line no-new-func
      const hook = new Function(...Object.keys(dependencies), compiled)(
        ...Object.values(dependencies)
      ) as (limit: number) => [unknown, () => Promise<void>, unknown];
      const render = () => {
        hookIndex = 0;
        const result = hook(25);
        firstRender = false;
        return result;
      };
      const [, load] = render();
      const pending = load();
      await Promise.resolve(); // Let the immediate HTTP response enter decryption.
      if (action === 'unmount') cleanups.forEach((cleanup) => cleanup());
      else {
        if (action === 'settings')
          settings = { ...settings, defaults: { ...settings.defaults, dm: 'show_unread' } };
        else directRooms = new Set();
        render();
      }
      const store = getLocalNotifications(mx);
      let published = 0;
      let highlight = 0;
      const unsubscribe = store.subscribeRoom((_id, unread) => {
        published += 1;
        highlight = unread?.highlight ?? 0;
      });
      if (action !== 'unmount') refreshLocalNotifications(mx, room, settings, directRooms);
      published = 0;
      release();
      await pending;
      assert.equal(highlight, 0);
      if (action === 'unmount') {
        assert.equal(published, 0);
        assert.equal(pageWrites, 0);
      } else assert.equal(published, 1);
      unsubscribe();
    });
  }
}
