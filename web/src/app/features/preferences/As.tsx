import React, { ReactNode, useEffect, useMemo, useRef } from 'react';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { useAccount, useCommand } from '../../../backend/hooks';
import {
  useGlobalNotificationSettings,
  useKeptByBackend,
} from '../../hooks/useNotificationSettings';
import { unreadRulesOf } from '../../notifications/unreadRules';
import { OtherAccount } from '../../pages/client/sidebar/AccountRail';
import { makeHiddenMediaAtom } from '../../state/hiddenMedia';
import { HiddenMediaProvider } from '../../state/hooks/hiddenMedia';
import { HiddenMediaSync } from '../../state/hooks/hiddenMediaSync';
import { RoomNotificationOverridesProvider } from '../../state/hooks/roomNotificationOverrides';
import {
  RoomNotificationSync,
  useOwnRoomNotificationOverrides,
} from '../../state/hooks/roomNotificationSync';
import { makeRoomNotificationOverridesAtom } from '../../state/roomNotificationOverrides';
import { MessageKeysProvider } from '../recovery/MessageKeysProvider';

/** What is below acts as `who`: its commands, its streams, its pictures. */
export function As({ who, children }: { who: AccountSummary; children: ReactNode }) {
  const now = useAccount();
  if (who.account === now) return children;
  return <OtherAccount summary={who}>{children}</OtherAccount>;
}

/** Hands the account's backend its rules again once a room's own setting changed here. */
function RoomRules() {
  const command = useCommand();
  const settings = useGlobalNotificationSettings();
  const kept = useKeptByBackend();
  const roomOverrides = useOwnRoomNotificationOverrides();
  const handed = useRef(roomOverrides);
  useEffect(() => {
    if (handed.current === roomOverrides) return;
    handed.current = roomOverrides;
    command('notifications.setRules', unreadRulesOf({ ...settings, roomOverrides }, kept)).catch(
      (error) => {
        // eslint-disable-next-line no-console
        console.warn('could not hand the unread rules to the backend', error);
      }
    );
  }, [command, settings, roomOverrides, kept]);
  return null;
}

/**
 * What the client keeps at hand of the open account, for one that is not:
 * its lists, in step with the account, and how its message keys stand.
 */
function OtherLists({ children }: { children: ReactNode }) {
  const account = useAccount();
  const hiddenMedia = useMemo(() => makeHiddenMediaAtom(account), [account]);
  const roomOverrides = useMemo(() => makeRoomNotificationOverridesAtom(account), [account]);
  return (
    <HiddenMediaProvider value={hiddenMedia}>
      <RoomNotificationOverridesProvider value={roomOverrides}>
        <HiddenMediaSync ask={false}>
          <RoomNotificationSync ask={false}>
            <RoomRules />
            <MessageKeysProvider>{children}</MessageKeysProvider>
          </RoomNotificationSync>
        </HiddenMediaSync>
      </RoomNotificationOverridesProvider>
    </HiddenMediaProvider>
  );
}

/**
 * `As`, with the account's lists of hidden media and of rooms with their own
 * notification setting, and its message keys; the client has those of the
 * open account.
 */
export function AsWithLists({ who, children }: { who: AccountSummary; children: ReactNode }) {
  const now = useAccount();
  if (who.account === now) return children;
  return (
    <OtherAccount summary={who}>
      <OtherLists>{children}</OtherLists>
    </OtherAccount>
  );
}
