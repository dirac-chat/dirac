import { useCallback, useEffect, useState } from 'react';
import { notifier, notifiesNatively } from '../../host/ways';
import {
  NativeNotificationState,
  notificationState,
  openNotificationSettings,
  requestNotificationPermission,
} from '../../utils/nativeNotifications';
import { shellNotificationPermission } from '../../utils/desktop';
import { browserShowsNotices } from '../../notifications/notices';

/**
 * Whether the system lets Dirac notify.
 * - `granted`: it does.
 * - `ask`: it has not been asked yet.
 * - `denied`: it does not, and only its own settings can change that.
 * - `missing`: this browser has no notifications.
 */
export type NotifyPermission = 'granted' | 'ask' | 'denied' | 'missing';

const ofPage = (): NotifyPermission => {
  if (!('Notification' in window)) return 'missing';
  const { permission } = window.Notification;
  if (permission === 'default') return 'ask';
  return permission;
};

const ofPhone = ({ permission, enabled }: NativeNotificationState): NotifyPermission => {
  if (permission === 'denied') return 'denied';
  if (permission !== 'granted') return 'ask';
  return enabled ? 'granted' : 'denied';
};

/** What the system allows now, looked at again whenever the user comes back to Dirac. */
export const useNotifyPermission = () => {
  const who = notifier();
  const [permission, setPermission] = useState<NotifyPermission>(
    who === 'page' ? ofPage : 'granted'
  );
  /** The kinds of notifications turned off in Android's settings. */
  const [blocked, setBlocked] = useState<string[]>([]);

  const [noPushService, setNoPushService] = useState(false);

  const look = useCallback(async () => {
    if (who === 'page') {
      const says = ofPage();
      // Allowed, but by a browser that takes none from Dirac.
      setPermission(says === 'granted' && !(await browserShowsNotices()) ? 'missing' : says);
    }
    // An unanswered question of the system's is no refusal: it asks by itself.
    if (who === 'app') {
      setPermission((await shellNotificationPermission()) === 'denied' ? 'denied' : 'granted');
    }
    if (!notifiesNatively()) return;
    const state = await notificationState();
    setPermission(ofPhone(state));
    setBlocked((now) => (now.join() === state.blocked.join() ? now : state.blocked));
    setNoPushService(state.noPushService === true);
  }, [who]);

  useEffect(() => {
    const again = () => {
      if (document.visibilityState === 'visible') look().catch(() => undefined);
    };
    again();
    window.addEventListener('focus', again);
    document.addEventListener('visibilitychange', again);
    return () => {
      window.removeEventListener('focus', again);
      document.removeEventListener('visibilitychange', again);
    };
  }, [look]);

  const ask = useCallback(async () => {
    if (notifiesNatively()) await requestNotificationPermission();
    else await window.Notification.requestPermission();
    await look();
  }, [look]);

  return {
    permission,
    blocked,
    /** This copy of the app has no push service, whatever the user allows (iOS). */
    noPushService,
    ask,
    /** Opens the system's own settings, where an app can. */
    openSystem: notifiesNatively() ? openNotificationSettings : undefined,
  };
};
