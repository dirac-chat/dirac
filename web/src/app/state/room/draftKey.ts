/**
 * Where a draft belongs: a room's main timeline, or one thread of it, for one
 * account and one sign-in of that account.
 */
export type DraftPlace = {
  account: string;
  roomId: string;
  threadRootId?: string;
  signIn?: string;
};

/**
 * The name of a place. Drafts are stored on people's devices under it, so it
 * may never change.
 */
export const draftKey = (
  account: string,
  roomId: string,
  threadRootId?: string,
  signIn?: string
): string =>
  `${JSON.stringify(account)} ${JSON.stringify([roomId, threadRootId ?? null, signIn ?? null])}`;

const isTextOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

/** A text as JSON, which may have spaces and brackets of its own, and a list. */
const NAME = /^("(?:[^"\\]|\\.)*") (\[.*\])$/s;

/** The place of a name; undefined for what is no such name. */
export const draftPlaceOf = (key: string): DraftPlace | undefined => {
  const parts = NAME.exec(key);
  if (!parts) return undefined;
  try {
    const [account, within] = parts.slice(1).map((part): unknown => JSON.parse(part));
    if (typeof account !== 'string' || !Array.isArray(within)) return undefined;
    const [roomId, threadRootId, signIn] = within as unknown[];
    if (typeof roomId !== 'string' || !isTextOrNull(threadRootId) || !isTextOrNull(signIn)) {
      return undefined;
    }
    return {
      account,
      roomId,
      threadRootId: threadRootId ?? undefined,
      signIn: signIn ?? undefined,
    };
  } catch {
    return undefined;
  }
};

/** The sign-in a draft is of; undefined also for what is no such name. */
export const signInOfDraft = (key: string): string | undefined => draftPlaceOf(key)?.signIn;
