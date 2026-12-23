/** Whether this browser lets the app keep a database. Never rejects. */
export const checkIndexedDBSupport = (): Promise<boolean> =>
  new Promise((resolve) => {
    try {
      const name = `checkIndexedDBSupport-${Date.now()}`;
      const opening = indexedDB.open(name);
      opening.onerror = () => resolve(false);
      opening.onsuccess = () => {
        resolve(true);
        // An open database is not deleted before the page is gone.
        opening.result.close();
        indexedDB.deleteDatabase(name);
      };
    } catch {
      // The storage is missing, or reading `indexedDB` itself is refused.
      resolve(false);
    }
  });
