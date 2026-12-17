import { addPluginListener, invoke, type PluginListener } from '@tauri-apps/api/core';
import { isTauriApp } from './desktop';
import { isAndroid } from './user-agent';
import type { NotificationTap } from '../state/notificationTap';

// Bridge to the Android app's notifications (`tauri-plugin-notifier`). The
// backend's notifier shows them by itself, natively, also while the page does
// not run; the page tells it the device's switches and what is on screen, and
// shows the state of the permission in Settings. The plugin is registered on
// Android only.

/** Whether the app shows its notifications natively, without the page. */
export const androidNotifications = (): boolean => isTauriApp() && isAndroid();

/** The device's switches, which the app keeps for when the page does not run. */
export type NotifierSettings = {
  enabled: boolean;
  sound: boolean;
  /** Whether a notification shows what the message says. */
  content: boolean;
};

export const setNotifierSettings = (settings: NotifierSettings): Promise<void> =>
  invoke('plugin:notifier|set_settings', { settings });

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

export type AndroidNotificationState = {
  permission: NotificationPermission;
  /** Android shows the app's notifications at all (the app's switch in the system's settings). */
  enabled: boolean;
  /** The channels the user turned off in the system's settings. */
  blocked: string[];
};

export const androidNotificationState = (): Promise<AndroidNotificationState> =>
  invoke<AndroidNotificationState>('plugin:notifier|state');

/**
 * The pushes Android delivered at a lower priority than they were sent with:
 * how many since the app was installed, and when the latest came
 * (milliseconds since the epoch). Nothing of the pushes themselves.
 */
export type DowngradedPushes = { count: number; times: number[] };

export const downgradedPushes = (): Promise<DowngradedPushes> =>
  invoke<DowngradedPushes>('plugin:notifier|downgraded_pushes');

/** Asks the user to let the app notify; Android asks only on 13 and later, and only twice. */
export const requestAndroidNotificationPermission = async (): Promise<NotificationPermission> =>
  (await invoke<{ permission: NotificationPermission }>('plugin:notifier|request_permission'))
    .permission;

/** Opens the system's settings for the app's notifications. */
export const openAndroidNotificationSettings = (): Promise<void> =>
  invoke('plugin:notifier|open_settings');

/** The notification the user tapped last, once; also one that launched the app. */
export const takeNotificationTap = async (): Promise<NotificationTap | undefined> =>
  (await invoke<{ tap?: NotificationTap }>('plugin:notifier|take_tap')).tap;

/** Stops a tap listener; a refusal leaves it registered, which is only logged. */
const removeTapListener = (listener: PluginListener) =>
  listener.unregister().catch((error) => {
    // eslint-disable-next-line no-console
    console.warn('could not stop listening for notification taps:', error);
  });

/** Calls `handler` when the user taps a notification; the tap is then taken with `takeNotificationTap`. */
export const onNotificationTap = (handler: () => void): (() => void) => {
  let listener: PluginListener | undefined;
  let stopped = false;
  addPluginListener('notifier', 'tap', handler).then(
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
