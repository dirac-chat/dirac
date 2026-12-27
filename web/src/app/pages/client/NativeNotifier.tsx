import { notifiesNatively } from '../../host/ways';
import { useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { useQuietHere } from '../../state/hooks/notifiesHere';
import { useSetting } from '../../state/preferences';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useInboxNotificationsSelected } from '../../hooks/router/useInbox';
import { useAccount } from '../../../backend/hooks';
import {
  notificationState,
  requestNotificationPermission,
  setNotifierFocus,
  setNotifierSettings,
} from '../../utils/nativeNotifications';
import { notifierSettingsKeptAtom, switchesNotKept } from '../../state/notifierSettingsKept';
import { usePicturesHeld } from '../../state/hooks/picturesHeld';

/** Set once the system was asked for the permission at sign-in: Settings asks again. */
const ASKED_KEY = 'diracNotificationPermissionAsked';

/**
 * Has the system ask the user once, the first time an account is open after
 * sign-in, to let Dirac notify (Android 13 and later, and iOS). Later it is
 * Settings'.
 */
const askOnce = async () => {
  try {
    if (localStorage.getItem(ASKED_KEY)) return;
  } catch {
    return;
  }
  const { permission } = await notificationState();
  if (permission !== 'prompt' && permission !== 'prompt-with-rationale') return;
  try {
    localStorage.setItem(ASKED_KEY, '1');
  } catch {
    return;
  }
  await requestNotificationPermission();
};

const failed = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('could not reach the app notifications:', error);
};

/**
 * On Android and iOS notifications show natively, for every signed-in account,
 * also while the page does not run. The page tells the app the device's
 * switches, which it keeps, and what is in front of the user, for which
 * nothing shows while the app is on screen; and it asks for the permission
 * once after sign-in.
 */
export function NativeNotifier() {
  const account = useAccount();
  const roomId = useSelectedRoom();
  const inbox = useInboxNotificationsSelected();
  const [enabled] = useSetting('notifyHere');
  const [sound] = useSetting('notifySound');
  const [content] = useSetting('notifyContent');
  const pictures = !usePicturesHeld();
  const quiet = useQuietHere();
  const setKept = useSetAtom(notifierSettingsKeptAtom);

  useEffect(() => {
    if (!notifiesNatively()) return;
    setNotifierSettings({ enabled, sound, content, pictures }, [...quiet]).then(
      () => setKept(true),
      (error) => {
        if (switchesNotKept(error)) setKept(false);
        failed(error);
      }
    );
  }, [enabled, sound, content, pictures, quiet, setKept]);

  useEffect(() => {
    if (!notifiesNatively()) return;
    setNotifierFocus({ account, roomId, inbox }).catch(failed);
  }, [account, roomId, inbox]);

  useEffect(() => {
    if (!notifiesNatively()) return undefined;
    // After the first frame of the client, not over the sign-in.
    const timer = window.setTimeout(() => {
      askOnce().catch(failed);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, []);

  return null;
}
