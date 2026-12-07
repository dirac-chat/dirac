import { useEffect } from 'react';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useInboxNotificationsSelected } from '../../hooks/router/useInbox';
import { useAccount } from '../../../backend/hooks';
import {
  androidNotifications,
  setNotifierFocus,
  setNotifierSettings,
} from '../../utils/androidNotifications';

const failed = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('could not reach the app notifications:', error);
};

/**
 * On Android the app shows notifications natively, for every signed-in
 * account, also while the page does not run. The page tells it the device's
 * switches, which it keeps, and what is in front of the user, for which it
 * shows nothing while the app is on screen.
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

  return null;
}
