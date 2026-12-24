import { useCallback, useEffect, useState } from 'react';
import { notifier } from '../../host/ways';
import {
  AndroidNotificationState,
  androidNotificationState,
  openAndroidNotificationSettings,
  requestAndroidNotificationPermission,
} from '../../utils/androidNotifications';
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

const ofAndroid = ({ permission, enabled }: AndroidNotificationState): NotifyPermission => {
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
    if (who !== 'android') return;
    const state = await androidNotificationState();
    setPermission(ofAndroid(state));
    setBlocked((now) => (now.join() === state.blocked.join() ? now : state.blocked));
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
    if (who === 'android') await requestAndroidNotificationPermission();
    else await window.Notification.requestPermission();
    await look();
  }, [who, look]);

  return {
    permission,
    blocked,
    ask,
    /** Opens the system's own settings, where an app can. */
    openSystem: who === 'android' ? openAndroidNotificationSettings : undefined,
  };
};
