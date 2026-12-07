import { useEffect } from 'react';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useInboxNotificationsSelected } from '../../hooks/router/useInbox';
import { useAccount } from '../../../backend/hooks';
import {
  androidNotificationState,
  androidNotifications,
  requestAndroidNotificationPermission,
  setNotifierFocus,
  setNotifierSettings,
} from '../../utils/androidNotifications';

/** Set once Android was asked for the permission at sign-in: Settings asks again. */
const ASKED_KEY = 'diracNotificationPermissionAsked';

/**
 * Asks Android once, the first time an account is open after sign-in, to let
 * Dirac notify (Android 13 and later ask the user). Later it is Settings'.
 */
const askOnce = async () => {
  try {
    if (localStorage.getItem(ASKED_KEY)) return;
  } catch {
    return;
  }
  const { permission } = await androidNotificationState();
  if (permission !== 'prompt' && permission !== 'prompt-with-rationale') return;
  try {
    localStorage.setItem(ASKED_KEY, '1');
  } catch {
    return;
  }
  await requestAndroidNotificationPermission();
};

const failed = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('could not reach the app notifications:', error);
};

/**
 * On Android the app shows notifications natively, for every signed-in
 * account, also while the page does not run. The page tells it the device's
 * switches, which it keeps, and what is in front of the user, for which it
 * shows nothing while the app is on screen; and it asks for the permission
 * once after sign-in.
 */
export function AndroidNotifier() {
  const account = useAccount();
  const roomId = useSelectedRoom();
  const inbox = useInboxNotificationsSelected();
  const [enabled] = useSetting(settingsAtom, 'showNotifications');
  const [sound] = useSetting(settingsAtom, 'isNotificationSounds');
  const [content] = useSetting(settingsAtom, 'showNotificationContent');

  useEffect(() => {
    if (!androidNotifications()) return;
    setNotifierSettings({ enabled, sound, content }).catch(failed);
  }, [enabled, sound, content]);

  useEffect(() => {
    if (!androidNotifications()) return;
    setNotifierFocus({ account, roomId, inbox }).catch(failed);
  }, [account, roomId, inbox]);

  useEffect(() => {
    if (!androidNotifications()) return undefined;
    // After the first frame of the client, not over the sign-in.
    const timer = window.setTimeout(() => {
      askOnce().catch(failed);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, []);

  return null;
}
