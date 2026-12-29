import { addPluginListener, invoke, type PluginListener } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { notifier } from '../host/ways';
import type { NotificationTap } from '../state/notificationTap';

// Bridge to the notifications of the Android and the iOS app
// (`tauri-plugin-notifier`), which show without the page. The page tells the
// backend's notifier the device's switches and what is on screen, and shows
// the state of the permission in Settings. The plugin is registered on Android
// and iOS only.

/** The device's switches, which the app keeps for when the page does not run. */
export type NotifierSettings = {
  enabled: boolean;
  sound: boolean;
  /** Whether a notification shows what the message says. */
  content: boolean;
  /** Whether it shows people's and rooms' pictures, which the app fetches for it. */
  pictures: boolean;
};

/** Hands over the switches, and the accounts that stay quiet on this device. */
export const setNotifierSettings = (settings: NotifierSettings, quiet: string[]): Promise<void> =>
  invoke('plugin:notifier|set_settings', { settings, quiet });

/** What is in front of the user: no notification for it while the app is on screen. */
export type NotifierFocus = {
  account?: string;
  roomId?: string;
  /** The inbox's notifications. */
  inbox: boolean;
};

export const setNotifierFocus = (focus: NotifierFocus): Promise<void> =>
  invoke('plugin:notifier|set_focus', { focus });

/** Shows a notification that says notifications work. */
export const sendTestNotification = (): Promise<void> => invoke('plugin:notifier|test');

export type NotificationPermission = 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale';

export type NativeNotificationState = {
  permission: NotificationPermission;
  /** The system shows the app's notifications at all (the app's switch in the system's settings). */
  enabled: boolean;
  /** The channels the user turned off in the system's settings (Android). */
  blocked: string[];
  /** This copy of the app has no push service, whatever the user allows (iOS). */
  noPushService?: boolean;
};

export const notificationState = (): Promise<NativeNotificationState> =>
  invoke<NativeNotificationState>('plugin:notifier|state');

/**
 * The pushes Android delivered at a lower priority than they were sent with:
 * how many since the app was installed, and when the latest came
 * (milliseconds since the epoch). Nothing of the pushes themselves.
 */
export type DowngradedPushes = { count: number; times: number[] };

export const downgradedPushes = (): Promise<DowngradedPushes> =>
  invoke<DowngradedPushes>('plugin:notifier|downgraded_pushes');

/**
 * Asks the user to let the app notify; Android asks only on 13 and later, and
 * only twice, iOS only once.
 */
export const requestNotificationPermission = async (): Promise<NotificationPermission> =>
  (await invoke<{ permission: NotificationPermission }>('plugin:notifier|request_permission'))
    .permission;

/** Opens the system's settings for the app's notifications. */
export const openNotificationSettings = (): Promise<void> =>
  invoke('plugin:notifier|open_settings');

/** The notification the user tapped last, once; also one that launched the app. */
export const takeNotificationTap = async (): Promise<NotificationTap | undefined> =>
  (await invoke<{ tap?: NotificationTap }>('plugin:notifier|take_tap')).tap;

/** The event with which the iOS app says that a tap is there to take. */
const TAPPED = 'notification-tap';

/** Stops a tap listener; a refusal leaves it registered, which is only logged. */
const removeTapListener = (listener: Pick<PluginListener, 'unregister'>) =>
  listener.unregister().catch((error) => {
    // eslint-disable-next-line no-console
    console.warn('could not stop listening for notification taps:', error);
  });

/** Calls `handler` when the user taps a notification; the tap is then taken with `takeNotificationTap`. */
export const onNotificationTap = (handler: () => void): (() => void) => {
  let listener: Pick<PluginListener, 'unregister'> | undefined;
  let stopped = false;
  const listening: Promise<Pick<PluginListener, 'unregister'>> =
    notifier() === 'ios'
      ? listen(TAPPED, handler).then((unlisten) => ({ unregister: async () => unlisten() }))
      : addPluginListener('notifier', 'tap', handler);
  listening.then(
    (added) => {
      if (stopped) removeTapListener(added);
      else listener = added;
    },
    (error) => {
      // eslint-disable-next-line no-console
      console.error('failed to listen for notification taps:', error);
    }
  );
  return () => {
    stopped = true;
    if (listener) removeTapListener(listener);
  };
};
