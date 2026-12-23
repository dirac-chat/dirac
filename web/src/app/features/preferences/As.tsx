import React, { ReactNode, useEffect, useMemo, useRef } from 'react';
import { useAtomValue } from 'jotai';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { useAccount, useCommand } from '../../../backend/hooks';
import { useGlobalNotificationSettings } from '../../hooks/useNotificationSettings';
import { unreadRulesOf } from '../../notifications/unreadRules';
import { OtherAccount } from '../../pages/client/sidebar/AccountRail';
import { makeHiddenMediaAtom } from '../../state/hiddenMedia';
import { HiddenMediaProvider } from '../../state/hooks/hiddenMedia';
import { HiddenMediaSync } from '../../state/hooks/hiddenMediaSync';
import {
  RoomNotificationOverridesProvider,
  useRoomNotificationOverridesAtom,
} from '../../state/hooks/roomNotificationOverrides';
import { RoomNotificationSync } from '../../state/hooks/roomNotificationSync';
import { makeRoomNotificationOverridesAtom } from '../../state/roomNotificationOverrides';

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
  const roomOverrides = useAtomValue(useRoomNotificationOverridesAtom());
  const handed = useRef(roomOverrides);
  useEffect(() => {
    if (handed.current === roomOverrides) return;
    handed.current = roomOverrides;
    command('notifications.setRules', unreadRulesOf({ ...settings, roomOverrides })).catch(
      (error) => {
        // eslint-disable-next-line no-console
        console.warn('could not hand the unread rules to the backend', error);
      }
    );
  }, [command, settings, roomOverrides]);
  return null;
}

/** The lists of an account that is not the one open: kept here, and in step with the account. */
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
            {children}
          </RoomNotificationSync>
        </HiddenMediaSync>
      </RoomNotificationOverridesProvider>
    </HiddenMediaProvider>
  );
}

/**
 * `As`, with the account's lists of hidden media and of rooms with their own
 * notification setting too; the client has those of the open account.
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
