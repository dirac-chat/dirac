import { createClient, MatrixClient, IndexedDBStore, IndexedDBCryptoStore } from 'matrix-js-sdk';

import { cryptoCallbacks } from './secretStorageKeys';
import { clearNavToActivePathStore } from '../app/state/navToActivePath';
import { deleteLastActivePath } from '../app/pages/lastActivePath';
import { syncSessionToSW } from '../sw-session';
import { getMessageIndexClient } from '../app/features/message-index/MessageIndexClient';
import { destroyBackfillManager } from '../app/features/message-index/BackfillManager';
import { clearMessageCache } from '../app/plugins/message-cache';
import { clearMediaCache } from '../app/utils/media-cache';
import { clearPackMediaStore } from '../app/utils/pack-media-store';

type Session = {
  baseUrl: string;
  accessToken: string;
  userId: string;
  deviceId: string;
};

export const initClient = async (session: Session): Promise<MatrixClient> => {
  const indexedDBStore = new IndexedDBStore({
    indexedDB: global.indexedDB,
    localStorage: global.localStorage,
    dbName: 'web-sync-store',
  });

  const legacyCryptoStore = new IndexedDBCryptoStore(global.indexedDB, 'crypto-store');

  const mx = createClient({
    baseUrl: session.baseUrl,
    accessToken: session.accessToken,
    userId: session.userId,
    store: indexedDBStore,
    cryptoStore: legacyCryptoStore,
    deviceId: session.deviceId,
    timelineSupport: true,
    cryptoCallbacks: cryptoCallbacks as any,
    verificationMethods: ['m.sas.v1'],
  });

  await indexedDBStore.startup();
  await mx.initRustCrypto();

  mx.setMaxListeners(50);

  return mx;
};

export const startClient = async (mx: MatrixClient) => {
  await mx.startClient({
    lazyLoadMembers: true,
    threadSupport: true,
  });
};

export const clearCacheAndReload = async (mx: MatrixClient) => {
  mx.stopClient();
  clearNavToActivePathStore(mx.getSafeUserId());
  deleteLastActivePath();
  await mx.store.deleteAllData();
  window.location.reload();
};

export const logoutClient = async (mx: MatrixClient) => {
  syncSessionToSW();
  mx.stopClient();

  // Clean up message index
  destroyBackfillManager();
  try {
    const indexClient = getMessageIndexClient();
    if (indexClient.isInitialized()) {
      await indexClient.deleteDatabase();
      await indexClient.close();
    }
  } catch {
    // ignore message index cleanup errors
  }

  try {
    await mx.logout();
  } catch {
    // ignore if failed to logout
  }
  await mx.clearStores();
  window.localStorage.clear();
  clearMessageCache();
  clearMediaCache();
  // Fire-and-forget: clearPackMediaStore() never throws (see its own module
  // doc), but the reload below shouldn't wait on an IndexedDB round trip.
  clearPackMediaStore().catch(() => undefined);
  window.location.reload();
};

export const clearLoginData = async () => {
  syncSessionToSW();
  const dbs = await window.indexedDB.databases();

  dbs.forEach((idbInfo) => {
    const { name } = idbInfo;
    if (name) {
      window.indexedDB.deleteDatabase(name);
    }
  });

  window.localStorage.clear();
  clearMessageCache();
  clearMediaCache();
  // The loop above already deletes every IndexedDB database (this one
  // included), but call this too for symmetry with the other clear sites —
  // see the fire-and-forget note in logoutClient above.
  clearPackMediaStore().catch(() => undefined);
  window.location.reload();
};
