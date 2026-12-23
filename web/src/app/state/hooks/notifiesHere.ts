import { useMemo } from 'react';
import { useStreamItems } from '../../../backend/hooks';
import { useQuietAccounts } from '../quietAccounts';
import { settingsAtom } from '../settings';
import { useSetting } from './settings';

/** The accounts on this device that stay quiet here. */
export const useQuietHere = (): ReadonlySet<string> => {
  const accounts = useStreamItems('accounts', {}, undefined);
  return useQuietAccounts(useMemo(() => accounts.map((one) => one.account), [accounts]));
};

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
