import { appAnswers, appCommand, backendRuns } from '../app/host/ways';

/**
 * How the desktop app keeps the data on the device (`store_key.rs` in
 * `backend/host-tauri`): encrypted with a key in the system's secret store,
 * or in the clear and why. The page is never given the key.
 */
export type StoreEncryption =
  | { state: 'pending' }
  | { state: 'encrypted'; store: string }
  | { state: 'plain'; reason: string; conversionFailed?: boolean }
  | { state: 'notOffered' }
  | { state: 'notYet' };

const PLUGIN = 'plugin:dirac-host-tauri';

/**
 * How the data is kept, where an app keeps it: in its window, and in the
 * desktop app's browser tabs. Nothing where a server or the browser keeps
 * it.
 */
export const storeEncryption = async (): Promise<StoreEncryption | undefined> => {
  if (backendRuns() !== 'app' && !appAnswers()) return undefined;
  return appCommand<StoreEncryption>(`${PLUGIN}|store_encryption`);
};

/** What the settings say about how the app keeps the data on the device. */
export const storeEncryptionText = (
  encryption: StoreEncryption | undefined
): string | undefined => {
  switch (encryption?.state) {
    case 'encrypted':
      return `Encrypted. The key is kept in ${encryption.store}.`;
    case 'plain':
      if (encryption.conversionFailed) return `Not encrypted yet. ${encryption.reason}.`;
      return `Not encrypted: Dirac has no keychain or keyring that keeps the key on this computer (${encryption.reason}). It encrypts the data on a later start once one does, such as GNOME Keyring or KWallet with a login keyring.`;
    case 'notYet':
      return 'Not encrypted on this system yet: Dirac keeps the data on this computer as earlier versions did. A later version encrypts it.';
    default:
      return undefined;
  }
};

/**
 * Moves the data no key opens aside, at the user's word, so that the app
 * starts afresh. Nothing is deleted. Answers the folder it went to.
 */
export const setAsideUnreadableData = (): Promise<string> =>
  appCommand<string>(`${PLUGIN}|set_aside_unreadable_data`);

/** Why the app's backend may not start on the data as it is. */
export type StoreProblem = 'storeKeyLost' | 'secretStoreUnreachable' | 'storeNotConverted';

/** The marks the app's start errors begin with (`store_key.rs`). */
const MARKS: Record<string, StoreProblem> = {
  '[dirac:store-key-lost] ': 'storeKeyLost',
  '[dirac:secret-store-unreachable] ': 'secretStoreUnreachable',
  '[dirac:store-not-converted] ': 'storeNotConverted',
};

/** A start error about the data's key, and what it says without its mark. */
export const storeProblem = (
  error: string
): { problem: StoreProblem; message: string } | undefined => {
  const mark = Object.keys(MARKS).find((m) => error.startsWith(m));
  if (!mark) return undefined;
  return { problem: MARKS[mark], message: error.slice(mark.length) };
};

/**
 * Why the start fails when the page's storage could not be loaded
 * (`pageStorage.ts`): what the data's key says, when that is why. The page
 * must not run as if nothing were kept.
 */
export const pageStorageStartProblem = (
  problem: string | undefined
): { reason: StoreProblem | 'pageStorage'; message: string } | undefined => {
  if (problem === undefined) return undefined;
  const store = storeProblem(problem);
  return store
    ? { reason: store.problem, message: store.message }
    : { reason: 'pageStorage', message: problem };
};
