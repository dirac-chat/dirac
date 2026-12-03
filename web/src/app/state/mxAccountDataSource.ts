import { ClientEvent, MatrixClient, MatrixEvent, SyncState } from 'matrix-js-sdk';
import { AccountDataSource } from './accountDataMirror';

/**
 * An `AccountDataSource` on a matrix-js-sdk client. The app's mirrors run on
 * `backendAccountDataSource.ts`; this one is left for the mirror's tests in
 * `accountDataMirror.test.ts`, which drive a fake client through it.
 *
 * The gate opens at the first `SYNCING` state or the first `PREPARED` that is
 * not `fromCache`: the js-sdk's IndexedDB cache only persists periodically,
 * so it can lag the previous session's writes.
 */
export const mxAccountDataSource = (mx: MatrixClient): AccountDataSource => {
  let ready = mx.getSyncState() === SyncState.Syncing;

  return {
    get: (type) => mx.getAccountData(type as never)?.getContent(),
    set: async (type, content) => {
      await mx.setAccountData(type as never, content as never);
    },
    ready: () => ready,
    subscribe: (listener) => {
      const onSync = (state: SyncState, _prev: SyncState | null, data?: unknown) => {
        if (ready) return;
        const fromCache = (data as { fromCache?: boolean } | undefined)?.fromCache;
        if (state === SyncState.Syncing || (state === SyncState.Prepared && !fromCache)) {
          ready = true;
          listener();
        }
      };
      const onAccountData = (event: MatrixEvent) => listener(event.getType());
      mx.on(ClientEvent.Sync, onSync);
      mx.on(ClientEvent.AccountData, onAccountData);
      return () => {
        mx.removeListener(ClientEvent.Sync, onSync);
        mx.removeListener(ClientEvent.AccountData, onAccountData);
      };
    },
  };
};
