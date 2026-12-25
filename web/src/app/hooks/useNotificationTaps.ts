import { notifiesNatively } from '../host/ways';
import { useEffect, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { callChatAtom } from '../state/callEmbed';
import { useSwitchAccount } from './useSwitchAccount';
import { useOpenVerification } from './useOpenVerification';
import { tapDestination } from '../state/notificationTap';
import {
  onNotificationTap,
  takeNotificationTap,
} from '../utils/nativeNotifications';

const failed = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('could not open the notification tapped:', error);
};

/**
 * Opens what the user tapped in the notifications of the Android or the iOS app: the
 * account, at the room and the event, its invitations, or its verification
 * request. The app keeps a tap until the page takes it, so one that started
 * the app, or came while the page was loading, opens once `ready`: the
 * accounts are known.
 */
export const useNotificationTaps = (ready: boolean, active: string | undefined) => {
  // The latest switch action: a tap taken is opened even if the page moved
  // on meanwhile, never dropped.
  const switchAccount = useSwitchAccount();
  const switchRef = useRef(switchAccount);
  switchRef.current = switchAccount;
  const openVerification = useOpenVerification(active);
  const setCallChat = useSetAtom(callChatAtom);

  useEffect(() => {
    if (!ready || !notifiesNatively()) return undefined;
    const open = () => {
      takeNotificationTap().then((tap) => {
        if (!tap) return;
        // The call itself, not the chat that lies over it on a phone.
        if (tap.opens === 'call') setCallChat(false);
        const opened =
          tap.opens === 'verification'
            ? openVerification(tap.account)
            : switchRef.current(tap.account, tapDestination(tap), { notified: true });
        opened.then((outcome) => {
          if (outcome?.status === 'failed') failed(outcome.message);
        }, failed);
      }, failed);
    };
    open();
    const stop = onNotificationTap(open);
    // The nudge can be lost while the page was frozen in the background.
    const visible = () => {
      if (document.visibilityState === 'visible') open();
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', visible);
    };
  }, [ready, openVerification, setCallChat]);
};
