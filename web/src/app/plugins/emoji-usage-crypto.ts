import { MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import encryptAES from 'matrix-js-sdk/lib/utils/encryptAESSecretStorageItem';
import decryptAES from 'matrix-js-sdk/lib/utils/decryptAESSecretStorageItem';

// Rust crypto persists the backup decryption key across reloads; the SSSS
// callback cache does not. SDK AES/HMAC derives per-name keys with HKDF, using
// a distinct domain here. No new key is stored in plaintext or account data.
async function backupKey(mx: MatrixClient): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const cached = await mx.getCrypto?.()?.getSessionBackupPrivateKey();
  if (cached) return new Uint8Array(cached);
  try {
    const secret = await mx.secretStorage.get('m.megolm_backup.v1');
    if (secret) return Uint8Array.from(atob(secret), (character) => character.charCodeAt(0));
  } catch {
    /* Existing recovery may be locked. SSSS is an encrypted fallback. */
  }
  return undefined;
}

export async function writeEncryptedEmojiUsage(
  mx: MatrixClient,
  type: string,
  text: string | null
): Promise<void> {
  if (text === null) {
    await mx.secretStorage.store(type, null);
    return;
  }
  const key = await backupKey(mx);
  if (key) {
    const encryptedBackup = await encryptAES(text, key, `dirac-emoji-usage:${type}`);
    await mx.setAccountDataRaw(
      type as Parameters<MatrixClient['setAccountDataRaw']>[0],
      { encryptedBackup } as never
    );
  } else {
    await mx.secretStorage.store(type, text);
  }
}

export async function readEncryptedEmojiUsage(
  mx: MatrixClient,
  type: string,
  event: MatrixEvent
): Promise<string | undefined> {
  const { encryptedBackup } = event.getContent();
  if (encryptedBackup) {
    const key = await backupKey(mx);
    if (!key) throw new Error('Emoji history recovery key is not available');
    return decryptAES(encryptedBackup, key, `dirac-emoji-usage:${type}`);
  }
  return mx.secretStorage.get(type);
}
