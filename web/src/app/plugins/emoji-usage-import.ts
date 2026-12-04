import type { AccountSummary, KeptEmojiUsage } from '../../backend/protocol.gen';

/**
 * v1.9.3 kept each account's emoji usage in this browser under
 * `dirac-emoji-usage:<homeserver>:<user ID>:<name>`, both parts URI-encoded:
 * its journals, named as their account data type, with uses it may never
 * have written to the account's data, and its floor. They are handed to the
 * backend once, and only marked as handed once the backend has stored them.
 */
const PREFIX = 'dirac-emoji-usage:';
const JOURNAL = 'chat.dirac.emoji_usage.v1.';
const IMPORTED = 'dirac-emoji-usage-imported:';

/** The little of `Storage` this needs. */
export type KeptStorage = Pick<Storage, 'getItem' | 'setItem' | 'key' | 'length'>;

const read = (storage: KeptStorage, key: string): unknown => {
  try {
    return JSON.parse(storage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
};

const decode = (part: string): string | undefined => {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
};

/** What v1.9.3 kept in this browser of the account of `userId`. */
export const keptEmojiUsage = (storage: KeptStorage, userId: string): KeptEmojiUsage[] => {
  const kept: KeptEmojiUsage[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key?.startsWith(PREFIX)) {
      const [, user, ...rest] = key.slice(PREFIX.length).split(':');
      const name = rest.join(':');
      if (user !== undefined && decode(user) === userId) {
        const value = (name === 'floor' || name.startsWith(JOURNAL)) && read(storage, key);
        if (value && typeof value === 'object') kept.push({ name, value });
      }
    }
  }
  return kept;
};

const importedKey = (userId: string) => `${IMPORTED}${encodeURIComponent(userId)}`;

type Request = (entries: KeptEmojiUsage[], account: string) => Promise<unknown>;

/**
 * Hands what v1.9.3 kept of an account's emoji usage to the backend, once.
 * Rejects when the backend did not store it, to try again later.
 */
export const importEmojiUsage = async (
  storage: KeptStorage,
  request: Request,
  account: string,
  userId: string
): Promise<void> => {
  if (storage.getItem(importedKey(userId)) !== null) return;
  const entries = keptEmojiUsage(storage, userId);
  if (entries.length > 0) await request(entries, account);
  storage.setItem(importedKey(userId), '1');
};

/**
 * Imports what v1.9.3 kept for each account once it is ready, for as long
 * as the app runs; one that fails is tried again when the accounts change.
 */
export const importEmojiUsageOfAccounts = (
  storage: () => KeptStorage | undefined,
  request: Request,
  accounts: () => readonly AccountSummary[],
  subscribe: (listener: () => void) => unknown
): void => {
  const started = new Set<string>();
  const check = () => {
    accounts().forEach(({ account, phase, userId }) => {
      if (phase !== 'ready' || !userId || started.has(account)) return;
      let kept: KeptStorage | undefined;
      try {
        kept = storage();
      } catch {
        kept = undefined;
      }
      if (!kept) return;
      started.add(account);
      importEmojiUsage(kept, request, account, userId).catch(() => {
        started.delete(account);
      });
    });
  };
  check();
  subscribe(check);
};
