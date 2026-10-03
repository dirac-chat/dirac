import React, { ReactNode, createContext, useContext, useMemo } from 'react';
import { useStore } from 'jotai';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { MirrorCounts, SyncController } from '../accountDataMirror';
import {
  ROOM_NOTIFICATION_SYNC_FEATURE,
  makeRoomNotificationMirrorConfig,
} from '../roomNotificationSync';
import { useRoomNotificationOverridesAtom } from './roomNotificationOverrides';
import { settingsAtom } from '../settings';
import { useSetting } from './settings';
import { useAccountDataMirror } from './accountDataMirror';
import { mxAccountDataSource } from '../mxAccountDataSource';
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

const RoomNotificationSyncContext = createContext<SyncController | null>(null);

export const useRoomNotificationSyncController = (): SyncController => {
  const controller = useContext(RoomNotificationSyncContext);

  if (!controller) {
    throw new Error('RoomNotificationSync controller is not provided!');
  }

  return controller;
};

type RoomNotificationSyncProps = {
  children: ReactNode;
};

/**
 * Keeps the per-room notification overrides following the account, and exposes
 * the controller the settings tile, the per-room menu, and the startup join
 * prompt drive.
 *
 * Two transports, because only one of the four controls has a standard Matrix
 * shape: the three dirac-only levels ride in `chat.dirac.room_notifications`,
 * while `Mute Room` is the ordinary `override` push rule Element and Cinny
 * write — so a mute made anywhere shows up everywhere, and the server's own
 * evaluation (email, `/sync` counts) agrees with it. All of the mechanism lives
 * in `AccountDataMirror`; this is the feature's config plus its wording. Mount
 * exactly once, inside `RoomNotificationOverridesProvider`.
 *
 * Gated by the per-device `syncRoomNotificationOverrides` setting. With it off
 * the device neither pushes nor adopts — no rule is written and rules written
 * elsewhere are ignored — which is the only way "mute this room on the phone
 * only" can work.
 */
export function RoomNotificationSync({ children }: RoomNotificationSyncProps) {
  const mx = useMatrixClient();
  // Same assertion as `ClientInitStorageAtom`, which builds the atom this
  // mirrors: an empty user id here would silently share one marker key (and
  // one prompt) between accounts.
  const userId = mx.getUserId()!;
  const overridesAtom = useRoomNotificationOverridesAtom();
  const store = useStore();
  const [syncEnabled, setSyncEnabled] = useSetting(settingsAtom, 'syncRoomNotificationOverrides');

  const source = useMemo(() => mxAccountDataSource(mx), [mx]);
  const config = useMemo(
    () => makeRoomNotificationMirrorConfig({ mx, userId, store, overridesAtom, setSyncEnabled }),
    [mx, userId, store, overridesAtom, setSyncEnabled]
  );

  const controller = useAccountDataMirror(source, config, syncEnabled);

  const promptEntry = useMemo(
    () =>
      controller.status === 'pending-join'
        ? {
            feature: ROOM_NOTIFICATION_SYNC_FEATURE,
            priority: SYNC_JOIN_PROMPT_PRIORITY.roomNotifications,
            copy: ROOM_NOTIFICATION_SYNC_COPY,
            controller,
          }
        : undefined,
    [controller]
  );
  useRegisterSyncJoinPrompt(promptEntry);

  return (
    <RoomNotificationSyncContext.Provider value={controller}>
      {children}
    </RoomNotificationSyncContext.Provider>
  );
}
