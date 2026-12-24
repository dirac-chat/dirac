import { appAnswers } from '../host/ways';
import { useCallback, useEffect, useState } from 'react';
import { getActiveProxyUrl } from '../utils/desktop';
import { useDesktopSettings } from './useDesktopSettings';

/**
 * Whether the desktop app runs through a proxy, which the system's browser
 * does not use. `loading` until the app's settings are read, `failed` when
 * they cannot be: a page that would send the user to the browser waits for
 * this, so no one signs in there unknowingly without the proxy.
 */
export type LaunchProxy =
  | { state: 'loading' }
  | { state: 'known'; proxied: boolean }
  | { state: 'failed'; retry: () => void };

export const useLaunchProxy = (): LaunchProxy => {
  const desktop = appAnswers();
  const settings = useDesktopSettings();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    if (!desktop || settings) return undefined;
    let alive = true;
    setFailed(false);
    // Fills the settings in on success; only a failure needs saying here.
    getActiveProxyUrl().catch(() => {
      if (alive) setFailed(true);
    });
    return () => {
      alive = false;
    };
  }, [desktop, settings, attempt]);

  if (!desktop) return { state: 'known', proxied: false };
  // The app itself could not read whether there is one.
  if (settings?.proxyUnread) return { state: 'failed', retry };
  if (settings) return { state: 'known', proxied: !!settings.activeProxyUrl };
  if (failed) return { state: 'failed', retry };
  return { state: 'loading' };
};
