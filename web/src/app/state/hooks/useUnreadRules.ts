import { useEffect, useMemo } from 'react';
import { useAccount, useBackend, useCommand, useStreamItems } from '../../../backend/hooks';
import {
  useGlobalNotificationSettings,
  useNotificationSettings,
} from '../../hooks/useNotificationSettings';
import { unreadRulesOf } from '../../notifications/unreadRules';
import { storedRoomNotificationOverrides } from '../roomNotificationOverrides';

const warn = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.warn('could not hand the unread rules to the backend', error);
};

/**
 * Hands the backend this device's rules for unread counts whenever they
 * change, and once when the account comes up. The backend keeps the last ones
 * for its next start, so the room list is right before this runs.
 *
 * The device-wide settings apply to every account signed in here, so the
 * other accounts get them too, each with its own room settings as stored on
 * this device: their totals in the account list follow a change at once.
 */
export const useUnreadRules = () => {
  const command = useCommand();
  const backend = useBackend();
  const account = useAccount();
  const settings = useNotificationSettings();
  const rules = useMemo(() => JSON.stringify(unreadRulesOf(settings)), [settings]);

  useEffect(() => {
    command('notifications.setRules', JSON.parse(rules)).catch(warn);
  }, [command, rules]);

  const accounts = useStreamItems('accounts', {}, undefined);
  const others = useMemo(
    () =>
      accounts
        .filter((other) => other.account !== account && other.phase === 'ready' && other.userId)
        .map((other) => other.account)
        .sort()
        .join('\n'),
    [accounts, account]
  );
  const global = useGlobalNotificationSettings();
  useEffect(() => {
    others
      .split('\n')
      .filter(Boolean)
      .forEach((other) => {
        const theirs = unreadRulesOf({
          ...global,
          roomOverrides: storedRoomNotificationOverrides(other),
        });
        backend.request('notifications.setRules', theirs, other).catch(warn);
      });
  }, [backend, global, others]);
};
