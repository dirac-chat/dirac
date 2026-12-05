import { invoke } from '@tauri-apps/api/core';
import { nativeHostAvailable } from './tauriTransport';

/** Reads the session already kept for authenticated media by the browser host. */
const readMediaToken = (slot: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const open = indexedDB.open('dirac-sw');
    // Copy must not create or change the media database.
    open.onupgradeneeded = () => open.transaction?.abort();
    open.onerror = () => reject(new Error('The active session is unavailable.'));
    open.onsuccess = () => {
      const db = open.result;
      try {
        const request = db.transaction('media_sessions').objectStore('media_sessions').get(slot);
        request.onsuccess = () => {
          const token = request.result?.accessToken;
          if (typeof token === 'string' && token) resolve(token);
          else reject(new Error('The active session is unavailable.'));
        };
        request.onerror = () => reject(new Error('The active session is unavailable.'));
      } catch {
        reject(new Error('The active session is unavailable.'));
      } finally {
        db.close();
      }
    };
  });

/**
 * Tells the native host which account's Developer Tools page is open with
 * the switch on (`null`: none). The host copies only that account's token,
 * and only for this page load. The browser has nothing to tell.
 */
export const showDeveloperTools = async (account: string | null): Promise<void> => {
  if (!nativeHostAvailable()) return;
  await invoke('plugin:dirac-host-tauri|show_developer_tools', { account });
};

export const copyAccessToken = async (account: string, slot: string): Promise<void> => {
  if (nativeHostAvailable()) {
    await invoke('plugin:dirac-host-tauri|copy_access_token', { account });
    return;
  }
  const { clipboard } = navigator;
  if (!clipboard) throw new Error('The clipboard is unavailable.');
  if (typeof ClipboardItem === 'undefined' || !clipboard.write) {
    await clipboard.writeText(await readMediaToken(slot));
    return;
  }
  // Start the write within the click's user activation. The promise supplies
  // the token to the clipboard without displaying it or keeping it in state.
  const text = readMediaToken(slot).then((token) => new Blob([token], { type: 'text/plain' }));
  text.catch(() => undefined);
  await clipboard.write([new ClipboardItem({ 'text/plain': text })]);
};
