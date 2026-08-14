import { useSyncExternalStore } from 'react';
import {
  DesktopSettings,
  getDesktopSettingsSnapshot,
  subscribeDesktopSettings,
} from '../utils/desktop';

// Desktop settings, read live from the module-level store in utils/desktop
// (fetched once per process, kept fresh by the desktop-settings-changed
// event). All mounts share the one fetch and the one event subscription.
// `undefined` until the first load resolves, and forever outside the desktop
// shell. Updates after a set_* command arrive through the event the command
// emits — don't push command responses into state, they can be staler than
// an event that landed mid-flight.
export const useDesktopSettings = (): DesktopSettings | undefined =>
  useSyncExternalStore(subscribeDesktopSettings, getDesktopSettingsSnapshot);
