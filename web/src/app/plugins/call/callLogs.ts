/** The log Element Call keeps in the browser's storage of the app's origin. */
const LOG_DATABASE = 'logs-element-call';

export const deleteCallLogs = (): void => {
  try {
    indexedDB.deleteDatabase(LOG_DATABASE);
  } catch {
    // Without IndexedDB there is no log.
  }
};
