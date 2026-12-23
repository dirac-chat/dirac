import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useAccount, useCommand, useReplica, useSignIn } from '../../../backend/hooks';
import {
  AccountDataMirror,
  AccountDataMirrorConfig,
  AccountDataSource,
  MirrorStatus,
  SyncController,
} from '../accountDataMirror';
import { backendAccountDataSource } from '../backendAccountDataSource';
import { connectedAtom } from '../connectionState';

/**
 * An `AccountDataSource` on the backend for the given global account data
 * types, keeping their streams open while mounted. `types` is compared by
 * content. The streams wait for this run's first sync (`afterSync`), which is
 * what the source's gate relies on.
 */
export function useBackendAccountDataSource(types: string[]): AccountDataSource {
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  const command = useCommand();
  const typesKey = types.join('\n');

  const stores = useMemo(
    () =>
      Object.fromEntries(
        typesKey
          .split('\n')
          .map(
            (type) =>
              [
                type,
                replica.store('accountData', { type, afterSync: true }, account, signIn),
              ] as const
          )
      ),
    [replica, account, signIn, typesKey]
  );

  useEffect(() => {
    const all = Object.values(stores);
    all.forEach((store) => replica.retain(store));
    return () => all.forEach((store) => replica.release(store));
  }, [replica, stores]);

  return useMemo(
    () =>
      backendAccountDataSource({
        data: stores,
        setData: async (type, content) => {
          await command('account.setData', { type, content });
        },
      }),
    [stores, command]
  );
}

/**
 * Mount an `AccountDataMirror` for one feature and expose its controller.
 *
 * `source` and `config` must be referentially stable (build them with
 * `useMemo`): a new one tears the mirror down and reconciles from scratch. `syncEnabled` is the
 * per-device switch, read from `settings`; the mirror is told about changes
 * rather than rebuilt, so the dirty flag and the server-truth gate survive a
 * mid-session toggle.
 *
 * The returned controller's identity changes with `status` and `ready` and
 * with nothing else, so a tile that renders off it re-renders exactly when one
 * of those moves.
 */
export function useAccountDataMirror<TLocal>(
  source: AccountDataSource,
  config: AccountDataMirrorConfig<TLocal>,
  syncEnabled: boolean
): SyncController {
  const mirrorRef = useRef<AccountDataMirror<TLocal> | null>(null);
  const [status, setStatus] = useState<MirrorStatus>(syncEnabled ? 'synced' : 'off');
  const [ready, setReady] = useState(false);

  // Read inside the mount effect, which must not re-run when the switch flips.
  const syncEnabledRef = useRef(syncEnabled);
  syncEnabledRef.current = syncEnabled;

  useEffect(() => {
    const mirror = new AccountDataMirror(source, config, {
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
  }, [source, config]);

  useEffect(() => {
    mirrorRef.current?.setSyncEnabled(syncEnabled);
  }, [syncEnabled]);

  // What could not be sent goes once the homeserver is reached again.
  const connected = useAtomValue(connectedAtom);
  useEffect(() => {
    if (connected) mirrorRef.current?.retry();
  }, [connected]);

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
