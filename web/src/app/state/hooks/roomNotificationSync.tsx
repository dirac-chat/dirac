import React, {
  ReactNode,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
} from 'react';
import { useAtomValue, useStore } from 'jotai';
import { useAccount, useCommand, useReplica, useSignIn } from '../../../backend/hooks';
import type { RoomNotificationOverrides } from '../../notifications/types';
import { AccountDataEvent } from '../../../types/matrix/accountData';
import { MirrorCounts, SyncController } from '../accountDataMirror';
import {
  ROOM_NOTIFICATION_SYNC_FEATURE,
  makeRoomNotificationMirrorConfig,
} from '../roomNotificationSync';
import { makeShownOverrides } from '../mutesOfAccount';
import type { RoomNotificationOverridesAtom } from '../roomNotificationOverrides';
import { mutedRoomIds } from '../rooms';
import {
  RoomNotificationOverridesProvider,
  useRoomNotificationOverridesAtom,
} from './roomNotificationOverrides';
import { useSetting } from '../preferences';
import { useAccountDataMirror, useBackendAccountDataSource } from './accountDataMirror';
import { SYNC_JOIN_PROMPT_PRIORITY, SyncPromptCopy } from '../syncAcrossDevices';
import { useRegisterSyncJoinPrompt } from './syncAcrossDevices';

const roomCount = (count: number): string => `${count} ${count === 1 ? 'room' : 'rooms'}`;

export const ROOM_NOTIFICATION_SYNC_COPY: SyncPromptCopy = {
  joinTitle: 'Sync room notification settings?',
  joinLead: 'This device’s room notification settings differ from your account’s.',
  joinBody: (counts: MirrorCounts) =>
    `This device has custom notification settings for ${roomCount(counts.local)}. ` +
    `Your account has them for ${roomCount(counts.remote)}. ` +
    'Syncing means this device follows your account from now on.',
  keepLocalLabel: 'Keep this device’s settings',
  keepLocalNote:
    'replaces the settings on all your other devices, including which rooms are muted in ' +
    'other Matrix apps.',
  useRemoteLabel: 'Use account settings',
  leaveTitle: 'Stop syncing on this device?',
  leaveBody:
    'Changes you make on this device will no longer reach your other devices, and changes made ' +
    'elsewhere will not reach this one. Your other devices keep syncing with each other.',
  startFreshLabel: 'Start fresh',
  startFreshNote: 'clears this device’s custom room settings.',
  keepCurrentLabel: 'Keep current settings',
};

type RoomNotificationSyncValue = {
  controller: SyncController;
  /** What this device has of its own, without the account's mutes. */
  ownAtom: RoomNotificationOverridesAtom;
};
const RoomNotificationSyncContext = createContext<RoomNotificationSyncValue | null>(null);

const useRoomNotificationSync = (): RoomNotificationSyncValue => {
  const value = useContext(RoomNotificationSyncContext);
  if (!value) throw new Error('RoomNotificationSync controller is not provided!');
  return value;
};

export const useRoomNotificationSyncController = (): SyncController =>
  useRoomNotificationSync().controller;

/**
 * This device's own overrides, for the rules it hands to the backend. Not
 * what shows (`useRoomNotificationOverrides`): that has the account's mutes as
 * the backend says them, and handed back they would never end.
 */
export const useOwnRoomNotificationOverrides = (): RoomNotificationOverrides =>
  useAtomValue(useRoomNotificationSync().ownAtom);

/**
 * Whether muting or unmuting the room changes this device alone: not where
 * the device follows the account, nor for a mute that is the account's.
 */
export const useMuteStaysHere = (roomId: string): boolean => {
  const { controller, ownAtom } = useRoomNotificationSync();
  const own = useAtomValue(ownAtom)[roomId]?.muted === true;
  const shown = useAtomValue(useRoomNotificationOverridesAtom())[roomId]?.muted === true;
  return controller.status !== 'synced' && (own || !shown);
};

type RoomNotificationSyncProps = {
  /** Whether lists that differ are asked about at once; off for a settings page, which offers it. */
  ask?: boolean;
  children: ReactNode;
};

/**
 * Keeps the per-room notification overrides following the account, and exposes
 * the controller the settings tile, the per-room menu, and the startup join
 * prompt drive.
 *
 * Two transports, because only one of the four controls has a standard Matrix
 * shape: the three dirac-only levels ride in `chat.dirac.room_notifications`,
 * while `Mute this room` is the ordinary `override` push rule Element and Cinny
 * write — so a mute made anywhere shows up everywhere, and the server's own
 * evaluation (email, `/sync` counts) agrees with it. All of the mechanism lives
 * in `AccountDataMirror`; this is the feature's config plus its wording. Mount
 * exactly once, inside `RoomNotificationOverridesProvider`.
 *
 * Gated by the per-device `syncRoomNotificationOverrides` setting. With it off,
 * and until the user has joined in, the device neither pushes nor adopts: a room
 * can be muted on the phone only. A room the account mutes is muted here all the
 * same (`mutesOfAccount.ts`).
 */
const REMOTE_TYPES = [AccountDataEvent.DiracRoomNotifications, AccountDataEvent.PushRules];

export function RoomNotificationSync({ ask = true, children }: RoomNotificationSyncProps) {
  // The account `ClientInitStorageAtom` builds the overrides atom for, so the
  // joined marker and the prompt belong to the same account.
  const userId = useAccount();
  const command = useCommand();
  const overridesAtom = useRoomNotificationOverridesAtom();
  const store = useStore();
  const [syncEnabled, setSyncEnabled] = useSetting('syncRoomLevels');

  const source = useBackendAccountDataSource(REMOTE_TYPES);
  const config = useMemo(
    () =>
      makeRoomNotificationMirrorConfig({
        setRoomMuted: async (roomId, muted) => {
          await command('notifications.muteRoom', { roomId, muted });
        },
        userId,
        store,
        overridesAtom,
        setSyncEnabled,
      }),
    [command, userId, store, overridesAtom, setSyncEnabled]
  );

  const mirror = useAccountDataMirror(source, config, syncEnabled);
  const follows = mirror.status === 'synced';

  const { shownAtom, mutedAtom } = useMemo(
    () =>
      makeShownOverrides(overridesAtom, (roomId) =>
        command('notifications.muteRoom', { roomId, muted: false })
      ),
    [overridesAtom, command]
  );
  const replica = useReplica();
  const signIn = useSignIn();
  const rooms = useMemo(
    () => replica.store('rooms', {}, userId, signIn),
    [replica, userId, signIn]
  );
  useEffect(() => {
    if (follows) return undefined;
    replica.retain(rooms);
    return () => replica.release(rooms);
  }, [replica, rooms, follows]);
  const muted = useSyncExternalStore(rooms.subscribe, () => mutedRoomIds(rooms));
  // Before the page is painted: no room shows as not muted first.
  useLayoutEffect(
    () => store.set(mutedAtom, follows ? undefined : muted),
    [store, mutedAtom, follows, muted]
  );

  const controller = useMemo<SyncController>(
    () => ({
      ...mirror,
      counts: () => ({
        ...mirror.counts(),
        local: Object.keys(store.get(shownAtom)).length,
      }),
      join: async (keep) => {
        if (keep === 'remote') return mirror.join(keep);
        // The account gets what this device shows, its own mutes among it.
        const own = store.get(overridesAtom);
        const shown = store.get(shownAtom);
        store.set(overridesAtom, { type: 'SET_SYNCED', overrides: shown });
        try {
          return await mirror.join(keep);
        } catch (error) {
          store.set(overridesAtom, { type: 'SET_SYNCED', overrides: own });
          throw error;
        }
      },
    }),
    [mirror, store, overridesAtom, shownAtom]
  );

  const promptEntry = useMemo(
    () =>
      ask && controller.status === 'pending-join'
        ? {
            feature: ROOM_NOTIFICATION_SYNC_FEATURE,
            priority: SYNC_JOIN_PROMPT_PRIORITY.roomNotifications,
            copy: ROOM_NOTIFICATION_SYNC_COPY,
            controller,
          }
        : undefined,
    [ask, controller]
  );
  useRegisterSyncJoinPrompt(promptEntry);

  const value = useMemo(
    () => ({ controller, ownAtom: overridesAtom }),
    [controller, overridesAtom]
  );
  return (
    <RoomNotificationSyncContext.Provider value={value}>
      <RoomNotificationOverridesProvider value={shownAtom}>
        {children}
      </RoomNotificationOverridesProvider>
    </RoomNotificationSyncContext.Provider>
  );
}
