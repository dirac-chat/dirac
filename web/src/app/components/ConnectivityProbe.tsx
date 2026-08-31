/**
 * TEMPORARY on-device probe for the vendored `tauri-plugin-connectivity`.
 *
 * It exists only so the metered-network signal can be verified end to end on a
 * real phone (toggle Wi-Fi / mobile data / hotspot and watch the chip and the
 * console). It is NOT the future "auto-load media only on unmetered networks"
 * setting, and it must be deleted — this file plus the single
 * `<ConnectivityProbe />` mount in `src/app/pages/App.tsx` — once the signal is
 * confirmed working.
 *
 * Renders nothing outside the Android Tauri shell.
 *
 * Native surface (see src-tauri/plugins/tauri-plugin-connectivity):
 *   command  `plugin:connectivity|is_metered` -> { metered: boolean }
 *   event    plugin `connectivity`, event `metered-changed` -> { metered: boolean }
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { addPluginListener, invoke, type PluginListener } from '@tauri-apps/api/core';
import { isTauriApp } from '../utils/desktop';
import { isAndroid } from '../utils/user-agent';

type MeteredPayload = { metered: boolean };

const PLUGIN_NAME = 'connectivity';
const METERED_CHANGED_EVENT = 'metered-changed';
const IS_METERED_COMMAND = 'plugin:connectivity|is_metered';

const probeAvailable = (): boolean => isTauriApp() && isAndroid();

const clockTime = (): string => new Date().toLocaleTimeString();

export function ConnectivityProbe() {
  const [metered, setMetered] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [eventCount, setEventCount] = useState(0);
  const [lastEvent, setLastEvent] = useState<{ metered: boolean; at: string } | null>(null);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const res = await invoke<MeteredPayload>(IS_METERED_COMMAND);
      // eslint-disable-next-line no-console
      console.log('[connectivity] is_metered ->', res);
      if (!mounted.current) return;
      setMetered(res.metered);
      setError(null);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[connectivity] is_metered failed:', err);
      if (!mounted.current) return;
      setError(String(err));
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    if (!probeAvailable()) return undefined;

    let listener: PluginListener | undefined;
    let disposed = false;

    refresh();

    addPluginListener<MeteredPayload>(PLUGIN_NAME, METERED_CHANGED_EVENT, (payload) => {
      // eslint-disable-next-line no-console
      console.log('[connectivity] metered-changed ->', payload);
      if (!mounted.current) return;
      setMetered(payload.metered);
      setLastEvent({ metered: payload.metered, at: clockTime() });
      setEventCount((count) => count + 1);
    })
      .then((registered) => {
        if (disposed) {
          registered.unregister();
          return;
        }
        listener = registered;
        // eslint-disable-next-line no-console
        console.log('[connectivity] listening for metered-changed');
      })
      .catch((err) => {
        // eslint-disable-next-line no-console
        console.error('[connectivity] addPluginListener failed:', err);
        if (mounted.current) setError(String(err));
      });

    return () => {
      mounted.current = false;
      disposed = true;
      listener?.unregister().catch(() => {
        // Unregistering a listener on teardown is best-effort.
      });
    };
  }, [refresh]);

  if (!probeAvailable()) return null;

  let state = 'loading…';
  if (error) state = 'error';
  else if (metered !== null) state = metered ? 'METERED' : 'UNMETERED';

  return (
    <div
      style={{
        position: 'fixed',
        left: 8,
        bottom: 8,
        zIndex: 2147483647,
        maxWidth: 'calc(100vw - 16px)',
        padding: '4px 8px',
        borderRadius: 6,
        background: 'rgba(0, 0, 0, 0.78)',
        color: error ? '#ff8a80' : '#fff',
        font: '11px/1.35 ui-monospace, SFMono-Regular, Menlo, monospace',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        // Never intercept taps: the chip sits over the mobile sidebar controls
        // and the composer edge, and above modals. It is display-only — the
        // native side re-asserts the state on every foreground (onResume), so
        // there is nothing to refresh by hand.
        pointerEvents: 'none',
        userSelect: 'none',
      }}
    >
      {`net: ${state}\nevents: ${eventCount}${
        lastEvent ? ` · last ${lastEvent.metered ? 'M' : 'U'} @ ${lastEvent.at}` : ''
      }`}
      {error ? `\n${error}` : ''}
    </div>
  );
}
