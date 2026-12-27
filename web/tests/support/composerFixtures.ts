import { getDefaultStore } from 'jotai';
import { stageShareToRoom } from '../../src/app/features/share/stageShare';
import { draftKey, roomIdToUploadItemsAtomFamily } from '../../src/app/state/room/roomInputDrafts';
import { settings } from '../../src/app/state/preferences';
import { settingsAtom } from '../../src/app/state/settings';
import {
  type JournalRecord,
  newJournalRecord,
  putJournalRecord,
} from '../../src/app/state/outbox/journal';

/**
 * The key of the room's main draft that the composer uses: drafts are kept
 * per sign-in too, and the composer's sign-in is the one whose key it made.
 */
const composerDraftKey = (account: string, roomId: string): string => {
  const unsigned = draftKey(account, roomId);
  const prefix = unsigned.slice(0, -'null]'.length);
  const keys = [...roomIdToUploadItemsAtomFamily.getParams()].filter((key) =>
    key.startsWith(prefix)
  );
  return keys.find((key) => key !== unsigned) ?? unsigned;
};

const signInOfKey = (key: string): string | undefined => {
  const parts: unknown = JSON.parse(key.slice(key.indexOf(' [') + 1));
  return Array.isArray(parts) && typeof parts[2] === 'string' ? parts[2] : undefined;
};

/** The account's sign-in, as any message box it had open tells it. */
const signInOf = (account: string): string | undefined =>
  [...roomIdToUploadItemsAtomFamily.getParams()]
    .filter((key) => key.startsWith(`${JSON.stringify(account)} `))
    .map(signInOfKey)
    .find((signIn) => signIn !== undefined);

export const shareText = (account: string, roomId: string, text: string, files: File[] = []) =>
  stageShareToRoom(
    getDefaultStore(),
    account,
    roomId,
    { files, text },
    signInOfKey(composerDraftKey(account, roomId)) ?? signInOf(account)
  );

/** The smallest limit the settings keep, in bytes: 0.0001 MiB. */
const SMALLEST = 105;

/** Pictures from the smallest limit on are left alone, asked about or compressed. */
export const setLosslessCompression = (mode: 'off' | 'ask' | 'auto') => {
  settings.set('compress', mode !== 'off');
  settings.set('compress.lossless', {
    on: true,
    askAbove: SMALLEST,
    autoAbove: mode === 'auto' ? SMALLEST : null,
  });
};

/** When the new submission is durable, seed a submission with the old text shape. */
export const seedLegacyReply = async (
  newBody: string,
  body: string,
  replyTo: string
): Promise<boolean> => {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    // At the version the journal has made it, whichever that is.
    const request = indexedDB.open('dirac-submissions');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const entries = await new Promise<JournalRecord[]>((resolve, reject) => {
    const request = db.transaction('submissions').objectStore('submissions').getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).finally(() => db.close());
  const current = entries.find((entry) => entry.text?.content.body === newBody);
  if (!current) return false;
  await putJournalRecord(
    newJournalRecord(current.account, current.deviceId, crypto.randomUUID(), {
      kind: 'text',
      roomId: current.roomId,
      threadId: current.threadId,
      createdAt: current.createdAt + 1,
      txnIds: [crypto.randomUUID().replace(/-/g, '')],
      issued: 0,
      caption: { body },
      files: [],
      text: { content: { msgtype: 'm.text', body }, replyTo },
    })
  );
  return true;
};

export const setHideActivity = (hideActivity: boolean) => {
  const store = getDefaultStore();
  store.set(settingsAtom, { ...store.get(settingsAtom), hideActivity });
};

export const stagedCompressionReleased = (account: string, roomId: string, filename: string) => {
  const items = getDefaultStore().get(
    roomIdToUploadItemsAtomFamily(composerDraftKey(account, roomId))
  );
  const item = items.find(
    ({ originalFile }) => 'name' in originalFile && originalFile.name === filename
  );
  return item?.compression?.held === false;
};
