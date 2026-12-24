import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { useAccount, useBackend, useCommand, useStreamItems } from '../../../backend/hooks';
import {
  globalNotificationSettingsOf,
  subscribeToNotificationSettings,
  useGlobalNotificationSettings,
} from '../../hooks/useNotificationSettings';
import { unreadRulesOf } from '../../notifications/unreadRules';
import { settings as allSettings } from '../preferences';
import { storedRoomNotificationOverrides } from '../roomNotificationOverrides';
import { useOwnRoomNotificationOverrides } from './roomNotificationSync';

const warn = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.warn('could not hand the unread rules to the backend', error);
};

/**
 * Hands the backend this device's rules for unread counts whenever they
 * change, and once when the account comes up. The backend keeps the last ones
 * for its next start, so the room list is right before this runs.
 *
 * The other accounts signed in here get theirs too, each with its own room
 * settings as stored on this device: their totals in the account list follow a
 * change at once.
 */
export const useUnreadRules = () => {
  const command = useCommand();
  const backend = useBackend();
  const account = useAccount();
  const settings = useGlobalNotificationSettings();
  const roomOverrides = useOwnRoomNotificationOverrides();
  const keptByAccount = useSyncExternalStore(subscribeToNotificationSettings, () =>
    allSettings.keptBy(account ?? '')
  );
  const rules = useMemo(
    () => JSON.stringify(unreadRulesOf({ ...settings, roomOverrides }, keptByAccount)),
    [settings, roomOverrides, keptByAccount]
  );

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
  const levels = useSyncExternalStore(subscribeToNotificationSettings, () =>
    JSON.stringify(
      others
        .split('\n')
        .filter(Boolean)
        .map((other) => [globalNotificationSettingsOf(other), allSettings.keptBy(other)])
    )
  );
  useEffect(() => {
    const globals = JSON.parse(levels) as [
      ReturnType<typeof globalNotificationSettingsOf>,
      boolean
    ][];
    others
      .split('\n')
      .filter(Boolean)
      .forEach((other, index) => {
        const [global, kept] = globals[index];
        const theirs = unreadRulesOf(
          { ...global, roomOverrides: storedRoomNotificationOverrides(other) },
          kept
        );
        backend.request('notifications.setRules', theirs, other).catch(warn);
      });
  }, [backend, levels, others]);
};
