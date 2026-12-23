import { invoke } from '@tauri-apps/api/core';
import type { HostFile } from './hostFile';

/** Bytes to write over a file from `start`: `length` zeros unless `bytes` is given. */
export type Change = { start: number; length: number; bytes?: Uint8Array };

const base64 = (bytes: Uint8Array): string => {
  let text = '';
  bytes.forEach((byte) => {
    text += String.fromCharCode(byte);
  });
  return btoa(text);
};

/**
 * Writes over the app's own copy of a file shared to it (`amend_share` in
 * `backend/host-tauri`), which keeps its length: what the page shows and what
 * is sent of it are both the changed copy.
 */
export const amendShared = (file: HostFile, changes: Change[], call = invoke): Promise<void> =>
  call('plugin:dirac-host-tauri|amend_share', {
    share: file.share,
    changes: changes.map(({ start, length, bytes }) => ({
      start,
      length,
      bytes: bytes && base64(bytes),
    })),
  });
