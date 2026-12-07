import { useEffect, useRef } from 'react';
import { useSwitchAccount } from './useSwitchAccount';
import { tapDestination } from '../state/notificationTap';
import {
  androidNotifications,
  onNotificationTap,
  takeNotificationTap,
} from '../utils/androidNotifications';

const failed = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('could not open the notification tapped:', error);
};

/**
 * Opens what the user tapped in the Android app's notifications: the
 * account, at the room and the event, or its invitations. The app keeps a
 * tap until the page takes it, so one that started the app, or came while
 * the page was loading, opens once `ready`: the accounts are known.
 */
export const useAndroidNotificationTaps = (ready: boolean) => {
  // The latest switch action: a tap taken is opened even if the page moved
  // on meanwhile, never dropped.
  const switchAccount = useSwitchAccount();
  const switchRef = useRef(switchAccount);
  switchRef.current = switchAccount;

  useEffect(() => {
    if (!ready || !androidNotifications()) return undefined;
    const open = () => {
      takeNotificationTap().then((tap) => {
        if (!tap) return;
        switchRef.current(tap.account, tapDestination(tap)).then((outcome) => {
          if (outcome.status === 'failed') failed(outcome.message);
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
  }, [ready]);
};
