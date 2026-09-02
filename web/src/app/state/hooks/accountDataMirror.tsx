import { useEffect, useMemo, useRef, useState } from 'react';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import {
  AccountDataMirror,
  AccountDataMirrorConfig,
  MirrorStatus,
  SyncController,
} from '../accountDataMirror';

/**
 * Mount an `AccountDataMirror` for one feature and expose its controller.
 *
 * `config` must be referentially stable (build it with `useMemo`): a new one
 * tears the mirror down and reconciles from scratch. `syncEnabled` is the
 * per-device switch, read from `settings`; the mirror is told about changes
 * rather than rebuilt, so the dirty flag and the server-truth gate survive a
 * mid-session toggle.
 *
 * The returned controller's identity changes with `status` and `ready` and
 * with nothing else, so a tile that renders off it re-renders exactly when one
 * of those moves.
 */
export function useAccountDataMirror<TLocal>(
  config: AccountDataMirrorConfig<TLocal>,
  syncEnabled: boolean
): SyncController {
  const mx = useMatrixClient();
  const mirrorRef = useRef<AccountDataMirror<TLocal> | null>(null);
  const [status, setStatus] = useState<MirrorStatus>(syncEnabled ? 'synced' : 'off');
  const [ready, setReady] = useState(false);

  // Read inside the mount effect, which must not re-run when the switch flips.
  const syncEnabledRef = useRef(syncEnabled);
  syncEnabledRef.current = syncEnabled;

  useEffect(() => {
    const mirror = new AccountDataMirror(mx, config, {
      syncEnabled: syncEnabledRef.current,
      onStatusChange: setStatus,
      onReadyChange: () => setReady(true),
    });
    mirrorRef.current = mirror;
    // The constructor reconciles when the client is already past the
    // server-truth gate, so pick up whatever it settled on.
    setStatus(mirror.status);
    setReady(mirror.ready);

    return () => {
      mirrorRef.current = null;
      mirror.dispose();
    };
  }, [mx, config]);

  useEffect(() => {
    mirrorRef.current?.setSyncEnabled(syncEnabled);
  }, [syncEnabled]);

  return useMemo(
    () => ({
      status,
      ready,
      counts: () => mirrorRef.current?.counts() ?? { local: 0, remote: 0 },
      needsJoinPrompt: () => mirrorRef.current?.needsJoinPrompt() ?? false,
      join: (keep) => mirrorRef.current?.join(keep) ?? Promise.resolve(),
      leave: (keep) => mirrorRef.current?.leave(keep),
    }),
    [status, ready]
  );
}
