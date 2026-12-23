import React, { ReactNode, createContext, useContext, useMemo } from 'react';
import { useStore } from 'jotai';
import { useAccount } from '../../../backend/hooks';
import { AccountDataEvent } from '../../../types/matrix/accountData';
import { MirrorCounts, SyncController } from '../accountDataMirror';
import { HIDDEN_MEDIA_SYNC_FEATURE, makeHiddenMediaMirrorConfig } from '../hiddenMediaSync';
import { useHiddenMediaAtom } from './hiddenMedia';
import { settingsAtom } from '../settings';
import { useSetting } from './settings';
import { useAccountDataMirror, useBackendAccountDataSource } from './accountDataMirror';
import { SYNC_JOIN_PROMPT_PRIORITY, SyncPromptCopy } from '../syncAcrossDevices';
import { useRegisterSyncJoinPrompt } from './syncAcrossDevices';

const entryCount = (count: number): string => `${count} ${count === 1 ? 'entry' : 'entries'}`;

export const HIDDEN_MEDIA_SYNC_COPY: SyncPromptCopy = {
  joinTitle: 'Sync hidden media lists?',
  joinLead: 'This device’s hidden media lists differ from your account’s.',
  joinBody: (counts: MirrorCounts) =>
    `This device has ${entryCount(counts.local)} in its hidden media lists. ` +
    `Your account has ${entryCount(counts.remote)}. ` +
    'Syncing means this device follows your account from now on.',
  keepLocalLabel: 'Keep this device’s lists',
  keepLocalNote: 'replaces the hidden media lists on all your other devices.',
  useRemoteLabel: 'Use account lists',
  leaveTitle: 'Stop syncing on this device?',
  leaveBody:
    'Changes you make on this device will no longer reach your other devices, and changes made ' +
    'elsewhere will not reach this one. Your other devices keep syncing with each other.',
  startFreshLabel: 'Start fresh',
  startFreshNote: 'clears this device’s hidden media lists.',
  keepCurrentLabel: 'Keep current lists',
};

const HiddenMediaSyncContext = createContext<SyncController | null>(null);

export const useHiddenMediaSyncController = (): SyncController => {
  const controller = useContext(HiddenMediaSyncContext);

  if (!controller) {
    throw new Error('HiddenMediaSync controller is not provided!');
  }

  return controller;
};

type HiddenMediaSyncProps = {
  /** Whether lists that differ are asked about at once; off for a settings page, which offers it. */
  ask?: boolean;
  children: ReactNode;
};

/**
 * Keeps the synced hidden-media lists — the per-user media filter and the
 * per-room media auto-load switch — following the account through the
 * `chat.dirac.hidden_media` account data event (the backend's `accountData`
 * stream and `account.setData`), and exposes the controller the settings tile
 * and the startup join prompt drive.
 *
 * All of the mechanism (server-truth gate, dirty flag, echo suppression,
 * offline retry, the startup decision table) lives in `AccountDataMirror`;
 * this is the feature's config plus its wording. Mount exactly once, inside
 * `HiddenMediaProvider`.
 *
 * The whole thing is gated by the per-device `syncHiddenMediaLists` setting.
 * Turning it back ON no longer union-merges: joining sync is a choice between
 * this device's lists and the account's, and the prompt asks for it.
 */
const REMOTE_TYPES = [AccountDataEvent.DiracHiddenMedia];

export function HiddenMediaSync({ ask = true, children }: HiddenMediaSyncProps) {
  // The account `ClientInitStorageAtom` builds the mirrored atom for, so the
  // joined marker and the prompt belong to the same account.
  const userId = useAccount();
  const source = useBackendAccountDataSource(REMOTE_TYPES);
  const hiddenMediaAtom = useHiddenMediaAtom();
  const store = useStore();
  const [syncEnabled, setSyncEnabled] = useSetting(settingsAtom, 'syncHiddenMediaLists');

  const config = useMemo(
    () => makeHiddenMediaMirrorConfig({ userId, store, hiddenMediaAtom, setSyncEnabled }),
    [userId, store, hiddenMediaAtom, setSyncEnabled]
  );

  const controller = useAccountDataMirror(source, config, syncEnabled);

  const promptEntry = useMemo(
    () =>
      ask && controller.status === 'pending-join'
        ? {
            feature: HIDDEN_MEDIA_SYNC_FEATURE,
            priority: SYNC_JOIN_PROMPT_PRIORITY.hiddenMedia,
            copy: HIDDEN_MEDIA_SYNC_COPY,
            controller,
          }
        : undefined,
    [ask, controller]
  );
  useRegisterSyncJoinPrompt(promptEntry);

  return (
    <HiddenMediaSyncContext.Provider value={controller}>{children}</HiddenMediaSyncContext.Provider>
  );
}
