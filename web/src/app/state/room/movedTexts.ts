/**
 * Text messages that an earlier version moved out of a room where they were
 * held, because the room was not known as encrypted, into the composer of an
 * encrypted room. Messages are no longer moved, but such records may remain
 * from that version: each stays until its text has left that composer, and
 * until then a page start puts the text back (see `RestoreMovedTexts`).
 *
 * A record also names the held message by its transaction ID: a move cut
 * off between writing it down and cancelling the message is finished at the
 * next page start, by cancelling the message first (see `reconcileMoves`),
 * so that the text is never in both places.
 *
 * Kept in `localStorage`, which the app clears when an account is removed.
 * It holds the plaintext of a message bound for an encrypted room, as the
 * outbox's journal does.
 */

const KEY = 'dirac.movedTexts';

/** After this long a record is dropped, as the outbox's journal drops its own. */
export const MAX_MOVED_TEXT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type MovedText = {
  id: string;
  account: string;
  /** The room the message was held in. */
  from: string;
  /** The held message's transaction ID. */
  txnId?: string;
  /** The encrypted room whose composer has the text. */
  to: string;
  text: string;
  at: number;
  /** The held message is cancelled. */
  cancelled: boolean;
  /** The text left the composer it was moved to. */
  sent: boolean;
};

const read = (): MovedText[] => {
  try {
    const value = window.localStorage.getItem(KEY);
    const records = value ? JSON.parse(value) : [];
    return Array.isArray(records) ? records : [];
  } catch {
    return [];
  }
};

/** Throws if the records cannot be written. */
const write = (records: MovedText[]): void => {
  const now = Date.now();
  const kept = records.filter(
    (record) => !(record.cancelled && record.sent) && now - record.at < MAX_MOVED_TEXT_AGE_MS
  );
  if (kept.length === 0) window.localStorage.removeItem(KEY);
  else window.localStorage.setItem(KEY, JSON.stringify(kept));
};

const change = (id: string, update: Partial<MovedText>): void => {
  try {
    write(read().map((record) => (record.id === id ? { ...record, ...update } : record)));
  } catch {
    // Kept as it was: at worst the text comes back once more after a reload.
  }
};

/**
 * Writes a move down, before the held message is cancelled. Throws if it
 * cannot be written: the message then stays where it is.
 */
export const rememberMove = (
  move: Pick<MovedText, 'account' | 'from' | 'txnId' | 'to' | 'text'>
): MovedText => {
  const record: MovedText = {
    ...move,
    id: window.crypto.randomUUID(),
    at: Date.now(),
    cancelled: false,
    sent: false,
  };
  write([...read(), record]);
  return record;
};

/** The held message is cancelled. */
export const moveCancelled = (id: string): void => change(id, { cancelled: true });

/** The held message could not be cancelled (it is on its way): no move. */
export const forgetMove = (id: string): void => {
  try {
    write(read().filter((record) => record.id !== id));
  } catch {
    // Left to expire.
  }
};

/** A move of this held message that was cut off before it was cancelled. */
export const unfinishedMoveOf = (account: string, txnId: string): MovedText | undefined =>
  read().find(
    (record) => record.account === account && record.txnId === txnId && !record.cancelled
  );

/** Moves whose text is still to go into a composer after a reload. */
export const movesToRestore = (account: string): MovedText[] => {
  const now = Date.now();
  return read().filter(
    (record) =>
      record.account === account && !record.sent && now - record.at < MAX_MOVED_TEXT_AGE_MS
  );
};

/**
 * What was in the room's composer has left it: the moves into it are done.
 * No room (a thread's composer) ends none.
 */
export const composerSent = (account: string, roomId: string | undefined): void => {
  if (!roomId) return;
  const records = read();
  if (!records.some((record) => record.account === account && record.to === roomId && !record.sent))
    return;
  try {
    write(
      records.map((record) =>
        record.account === account && record.to === roomId ? { ...record, sent: true } : record
      )
    );
  } catch {
    // Kept as it was: at worst the text comes back once more after a reload.
  }
};

/** What became of the held message of a move cut off before it was cancelled. */
export type HeldMessageCancel = 'cancelled' | 'sending' | 'gone' | 'unknown';

/**
 * Puts the text of each move back in its composer, after finishing the moves
 * cut off before their held message was cancelled: the message is cancelled
 * first. One already on its way stays where it was, and the move is dropped;
 * one no longer queued (sent, or cancelled before the record said so) cannot
 * be told apart, so its text is put back too; one whose fate is not known
 * is left for the next start, its record kept.
 */
export const reconcileMoves = async (
  account: string,
  cancel: (move: MovedText) => Promise<HeldMessageCancel>,
  stage: (move: MovedText) => void
): Promise<void> => {
  // eslint-disable-next-line no-restricted-syntax
  for (const move of movesToRestore(account)) {
    let fate: HeldMessageCancel = 'cancelled';
    if (!move.cancelled && move.txnId) {
      // eslint-disable-next-line no-await-in-loop
      fate = await cancel(move).catch((): HeldMessageCancel => 'unknown');
      if (fate === 'sending') forgetMove(move.id);
      else if (fate !== 'unknown') moveCancelled(move.id);
    }
    if (fate === 'cancelled' || fate === 'gone') stage(move);
  }
};
