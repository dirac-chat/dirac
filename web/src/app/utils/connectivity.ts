import { addPluginListener, invoke, type PluginListener } from '@tauri-apps/api/core';
import { isTauriApp } from './desktop';
import { isAndroid } from './user-agent';

// Bridge to the app's own `tauri-plugin-connectivity` (Android only). The native
// side answers one question — is the network the device is on right now a
// metered one? — via the `is_metered` command, and pushes a `metered-changed`
// event whenever that answer changes. "No network at all" is reported as
// metered, which is the conservative answer for an "only on unmetered" feature.
//
// The plugin is registered only on Android (see
// `src-tauri/src/lib.rs`), so every call here has to survive the command simply
// not existing.

type MeteredPayload = { metered: boolean };

/** True only inside the Android Tauri shell, where the plugin is registered. */
export const isMeteredSignalAvailable = (): boolean => isTauriApp() && isAndroid();

/**
 * Current metered state. Resolves `false` (unmetered) wherever the signal does
 * not exist: a desktop or browser client has no reason to treat its connection
 * as expensive, and the caller should not have to special-case the platform.
 */
export const getMetered = async (): Promise<boolean> => {
  if (!isMeteredSignalAvailable()) return false;
  const res = await invoke<MeteredPayload>('plugin:connectivity|is_metered');
  return res?.metered === true;
};

/**
 * Subscribe to `metered-changed`. Resolves to an unregister fn.
 *
 * The native side re-emits the current value on every app resume (events fired
 * while the webview was frozen are dropped, so it cannot rely on its own
 * dedupe), which means repeats of a value we already hold are normal — the
 * callback must be idempotent.
 */
export const listenMeteredChanged = async (
  callback: (metered: boolean) => void
): Promise<() => void> => {
  if (!isMeteredSignalAvailable()) return () => undefined;
  const listener: PluginListener = await addPluginListener<MeteredPayload>(
    'connectivity',
    'metered-changed',
    (payload) => callback(payload?.metered === true)
  );
  return () => {
    listener.unregister().catch((err) => {
      // eslint-disable-next-line no-console
      console.warn('[connectivity] could not remove the listener', err);
    });
  };
};
