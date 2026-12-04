import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mediaSessionFor } from './sw-media-sessions';

const change = (run: (store: IDBObjectStore) => void) =>
  new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('dirac-sw', 2);
    open.onupgradeneeded = () =>
      open.result.createObjectStore('media_sessions', { keyPath: 'slot' });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction('media_sessions', 'readwrite');
      run(transaction.objectStore('media_sessions'));
      transaction.oncomplete = () => {
        db.close();
        resolve();
      };
      transaction.onerror = () => reject(transaction.error);
    };
  });

const media = 'https://matrix.example.org/_matrix/client/v1/media/download/example.org/abc';

test('a media session signed out is not used for the next request', async () => {
  await change((store) =>
    store.put({ slot: 's1', baseUrl: 'https://matrix.example.org', accessToken: 'token-1' })
  );
  assert.equal((await mediaSessionFor(media))?.accessToken, 'token-1');
  await change((store) => store.delete('s1'));
  assert.equal(await mediaSessionFor(media), undefined);
});

test('a token goes only to its own homeserver', async () => {
  await change((store) =>
    store.put({ slot: 's2', baseUrl: 'https://other.example.org', accessToken: 'token-2' })
  );
  assert.equal(await mediaSessionFor(media), undefined);
  await change((store) => store.delete('s2'));
});
