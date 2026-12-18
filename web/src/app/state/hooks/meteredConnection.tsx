import { has } from '../../host/ways';
import { useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { meteredConnectionAtom } from '../meteredConnection';
import {
  getMetered,
  listenMeteredChanged,
} from '../../utils/connectivity';

/**
 * Feeds `meteredConnectionAtom` from the native connectivity plugin. Mount
 * exactly once, app-level: the metered state is a property of the device's
 * network rather than of the logged-in session, and consumers must read the
 * shared atom instead of each invoking the command for themselves.
 *
 * Renders nothing, and does nothing at all outside the Android Tauri shell.
 */
export function MeteredConnectionBinder() {
  const setMetered = useSetAtom(meteredConnectionAtom);

  useEffect(() => {
    if (!has('meteredSignal')) return undefined;

    let disposed = false;
    let unlisten: (() => void) | undefined;
    // The event carries the whole value, so once one has arrived it is by
    // definition fresher than an `is_metered` call started before it. Without
    // this the seed could land last and reinstate the pre-change value.
    let sawEvent = false;

    // Subscribe before seeding: a change that happens while the command is in
    // flight would otherwise go unheard until the next one (or the next app
    // resume, where the native side re-asserts the state).
    listenMeteredChanged((metered) => {
      if (disposed) return;
      sawEvent = true;
      setMetered(metered);
    }).then(
      (unregister) => {
        if (disposed) {
          unregister();
          return;
        }
        unlisten = unregister;
      },
      (err) => {
        // Without the listener the state simply stops tracking changes; the
        // seed below still gives the launch-time answer, so media keeps
        // working. Not worth a retry loop — every app resume re-emits.
        // eslint-disable-next-line no-console
        console.warn('[connectivity] metered-changed listen failed', err);
      }
    );

    getMetered().then(
      (metered) => {
        if (disposed || sawEvent) return;
        setMetered(metered);
      },
      (err) => {
        // eslint-disable-next-line no-console
        console.warn('[connectivity] is_metered failed', err);
      }
    );

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [setMetered]);

  return null;
}

/**
 * Whether the current network is metered. Always `false` outside the Android
 * shell, so callers can treat it as a plain fact about the connection.
 */
export const useMeteredConnection = (): boolean => useAtomValue(meteredConnectionAtom);
