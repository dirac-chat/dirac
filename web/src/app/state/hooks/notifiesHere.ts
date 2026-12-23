import { useMemo } from 'react';
import { useQuietAccounts } from '../quietAccounts';
import { settingsAtom } from '../settings';
import { useSetting } from './settings';

/**
 * What the news of an account may do on this device: show a notification,
 * play a sound. The device's own switches, and off for an account that is
 * to stay quiet here.
 */
export const useNotifiesHere = (account: string): { show: boolean; sound: boolean } => {
  const [show] = useSetting(settingsAtom, 'showNotifications');
  const [sound] = useSetting(settingsAtom, 'isNotificationSounds');
  const quiet = useQuietAccounts(useMemo(() => [account], [account])).has(account);
  return { show: show && !quiet, sound: sound && !quiet };
};
