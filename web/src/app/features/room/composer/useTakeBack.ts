import { useCallback, useLayoutEffect, useRef } from 'react';
import { useStore } from 'jotai';
import type { Descendant } from 'slate';
import { useCommand } from '../../../../backend/hooks';
import { BlockType } from '../../../components/editor/types';
import { useIgnoredUsers } from '../../../hooks/useIgnoredUsers';
import type { MediaOutboxEntry } from '../../../state/outbox';
import {
  draftKey,
  restoreRoomInputDraftAtom,
  roomIdToReplyDraftAtomFamily,
  type IReplyDraft,
  type TUploadItem,
} from '../../../state/room/roomInputDrafts';
import { getEventDisplayBody } from '../../../utils/room';
import { filesOnTheWay } from './readFiles';

const linesOf = (text: string): Descendant[] =>
  text.split('\n').map((line) => ({ type: BlockType.Paragraph, children: [{ text: line }] }));

/** The words of an entry as they were written; older records have no more than their text. */
export const writtenIn = ({ draftFragment, caption }: MediaOutboxEntry): Descendant[] => {
  if (draftFragment) return draftFragment;
  return caption?.body ? linesOf(caption.body) : [];
};

/** The files of an entry that are not on their way yet, as if they were given anew. */
export const filesLeft = ({ items, issued }: MediaOutboxEntry): TUploadItem[] =>
  items.slice(issued).map((item) => ({
    ...item,
    id: crypto.randomUUID(),
    animatedImage: undefined,
    animatedThumbnail: { status: 'idle' },
  }));

/** What an entry answered, unless a file that has left took it along. */
export const replyLeft = ({
  replyTo,
  text,
  threadId,
  caption,
  issued,
}: MediaOutboxEntry): IReplyDraft | undefined => {
  if (issued > 0 && !caption) return undefined;
  if (replyTo) return replyTo;
  return text?.replyTo ? { eventId: text.replyTo, body: '', threadRoot: threadId } : undefined;
};

/**
 * The thread an entry goes back to, or none for the room: where it was
 * written. A reply into a thread that was written in the room has opened that
 * thread: as long as it is open, the entry goes back to its box.
 */
export const threadOf = (
  { threadId, draftThreadId }: MediaOutboxEntry,
  openThread: string | undefined
): string | undefined => {
  if (threadId === openThread || draftThreadId === undefined) return threadId;
  return draftThreadId ?? undefined;
};

type RawEvent = { type?: unknown; sender?: unknown; content?: Record<string, unknown> };

/** Gives a message that was canceled back to the place it was written in. */
export const useTakeBack = (
  account: string,
  roomId: string,
  /** The thread that is open. */
  threadRootId: string | undefined,
  signIn: string | undefined,
  onFilesBack: (key: string) => void
) => {
  const store = useStore();
  const command = useCommand();
  const ignoredUsers = useIgnoredUsers();
  const ignored = useRef(ignoredUsers);
  useLayoutEffect(() => {
    ignored.current = ignoredUsers;
  });

  const draftOf = useCallback(
    (entry: MediaOutboxEntry): string =>
      draftKey(account, roomId, threadOf(entry, threadRootId), signIn),
    [account, roomId, threadRootId, signIn]
  );

  /** Finds out whom and what a reply answers of which only the event is known. */
  const learn = useCallback(
    async (key: string, reply: IReplyDraft) => {
      const raw = (await command('event.raw', { roomId, eventId: reply.eventId }).catch(
        () => undefined
      )) as RawEvent | null | undefined;
      if (!raw || typeof raw.sender !== 'string' || typeof raw.type !== 'string') return;
      const content = raw.content ?? {};
      const body = getEventDisplayBody(raw.type, content);
      const replyAtom = roomIdToReplyDraftAtomFamily(key);
      if (!body || store.get(replyAtom) !== reply || ignored.current.includes(raw.sender)) return;
      const { formatted_body: formattedBody } = content;
      store.set(replyAtom, {
        ...reply,
        userId: raw.sender,
        body,
        formattedBody: typeof formattedBody === 'string' ? formattedBody : undefined,
      });
    },
    [command, roomId, store]
  );

  const takeBack = useCallback(
    (entry: MediaOutboxEntry): boolean => {
      // A sticker was never written.
      if (entry.text?.eventType === 'm.sticker') return true;
      const key = draftOf(entry);
      // They are for what else was written there: not for this.
      if (filesOnTheWay(store, key)) return false;
      const reply = replyLeft(entry);
      const files = filesLeft(entry);
      if (!store.set(restoreRoomInputDraftAtom, key, writtenIn(entry), reply, files)) return false;
      if (files.length > 0) onFilesBack(key);
      if (reply && !reply.userId) learn(key, reply);
      return true;
    },
    [draftOf, store, onFilesBack, learn]
  );

  return { takeBack, draftOf };
};
