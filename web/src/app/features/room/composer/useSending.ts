import { useCallback, useLayoutEffect, useRef } from 'react';
import { useStore } from 'jotai';
import type { Descendant, Editor } from 'slate';
import type { CommandRecord } from '../../../hooks/useCommands';
import { usePushNotice } from '../../../hooks/useNotice';
import {
  createOutboxEntry,
  createTextOutboxEntry,
  isToBeSent,
  outboxAtom,
  roomOutboxAtomFamily,
} from '../../../state/outbox';
import { buildStickerSend, type MsgContent } from '../../../state/outbox/sends';
import { composerSent } from '../../../state/room/movedTexts';
import {
  restoreDraftWordsAtom,
  roomIdToReplyDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  type IReplyDraft,
  type TUploadCaption,
  type TUploadItem,
} from '../../../state/room/roomInputDrafts';
import { POLL_REFUSED } from '../../../components/poll-create/pollPermission';
import { Command } from '../../../hooks/commands/descriptions';
import { copyOf } from './boxText';
import { filesOnTheWay } from './readFiles';
import {
  captionOf,
  commandFragment,
  makesMessage,
  messageOf,
  readWritten,
  threadOfReply,
  typedCommand,
} from './outgoing';

export type Sticker = { body: string; url: string; info: MsgContent };

type SendingOptions = {
  editor: Editor;
  account: string;
  roomId: string;
  /** The thread that is open. */
  threadRootId: string | undefined;
  draftId: string;
  showHidden: boolean;
  isMarkdown: boolean;
  commands: CommandRecord;
  canPoll: boolean;
  /**
   * What the person looks at, and which edit they are at: once that is
   * another, a message that is taken only then leads them nowhere.
   */
  visit: string;
  /** Empties the box, as its words are on their way. */
  onEmptied: () => void;
  onPoll: (question: string) => void;
  onEntryWithFiles: (entryId: string, items: TUploadItem[]) => void;
  onSent: ((threadId?: string) => void) | undefined;
};

/** Sends what is in the box and on its board, and does what its commands say. */
export const useSending = (options: SendingOptions) => {
  const {
    editor,
    account,
    roomId,
    threadRootId,
    draftId,
    showHidden,
    isMarkdown,
    commands,
    canPoll,
    onEmptied,
    onPoll,
    onEntryWithFiles,
  } = options;
  const store = useStore();
  const pushNotice = usePushNotice();
  const replyAtom = roomIdToReplyDraftAtomFamily(draftId);

  const latest = useRef<Pick<SendingOptions, 'visit' | 'onSent'>>(undefined);
  useLayoutEffect(() => {
    latest.current = { visit: options.visit, onSent: options.onSent };
    return () => {
      latest.current = undefined;
    };
  }, [options.visit, options.onSent]);

  const threadFor = useCallback(
    (reply: IReplyDraft | undefined) => threadOfReply(reply) ?? threadRootId,
    [threadRootId]
  );

  /** A message without files. */
  const sendText = useCallback(
    (
      message: { content: MsgContent; eventType?: string; fragment?: Descendant[] },
      reply: IReplyDraft | undefined,
      isTold: boolean
    ) => {
      const threadId = threadFor(reply);
      const isWaiting = store.get(roomOutboxAtomFamily(roomId)).some(isToBeSent);
      const leadsAway = threadId !== threadRootId;
      const asked = latest.current?.visit;
      const tell = () => latest.current?.onSent?.(threadId);
      const isToldLater = isTold && !isWaiting && !leadsAway;
      store.set(outboxAtom, {
        type: 'ADD',
        entry: createTextOutboxEntry({
          roomId,
          threadId,
          showHidden,
          draftThreadId: threadRootId ?? null,
          replyDraft: reply,
          draftFragment: message.fragment,
          content: message.content,
          eventType: message.eventType,
          replyTo: reply?.eventId,
          onAccepted: isToldLater
            ? () => {
                if (latest.current?.visit === asked) tell();
              }
            : undefined,
        }),
      });
      if (isTold && !isToldLater) window.setTimeout(tell);
    },
    [store, roomId, threadRootId, threadFor, showHidden]
  );

  const sendFiles = useCallback(
    (
      items: TUploadItem[],
      threadId: string | undefined,
      reply: IReplyDraft | undefined,
      caption?: TUploadCaption,
      fragment?: Descendant[]
    ) => {
      const entry = createOutboxEntry({
        roomId,
        threadId,
        showHidden,
        draftThreadId: threadRootId ?? null,
        caption,
        draftFragment: caption && fragment,
        replyTo: reply,
        items,
      });
      onEntryWithFiles(entry.id, items);
      store.set(outboxAtom, { type: 'ADD', entry });
      store.set(roomIdToUploadItemsAtomFamily(draftId), { type: 'DELETE', item: items });
    },
    [store, roomId, threadRootId, draftId, showHidden, onEntryWithFiles]
  );

  /** Has a command do its work. What it could not do goes back to where it was typed. */
  const run = useCallback(
    async (command: keyof CommandRecord, words: string, fragment: Descendant[]) => {
      let left: string | undefined;
      const reason = await commands[command].exe(words, (rest) => {
        left = rest;
      });
      if (reason === undefined) return;
      const back = left === undefined ? fragment : commandFragment(command, left);
      const isFree = !filesOnTheWay(store, draftId);
      if (isFree && store.set(restoreDraftWordsAtom, draftId, back)) pushNotice(reason, 'error');
      else {
        const typed = typedCommand(command, left ?? words);
        pushNotice(`${reason}. You typed: ${typed}`, 'error', { stays: true });
      }
    },
    [commands, store, draftId, pushNotice]
  );

  /** Sends all there is, or does what the command says. Without anything to send nothing happens. */
  const send = useCallback(() => {
    const items = store.get(roomIdToUploadItemsAtomFamily(draftId));
    const reply = store.get(replyAtom);
    const written = readWritten(editor, account, isMarkdown);
    const { command, plain } = written;
    const isKnown = (name: string): name is keyof CommandRecord =>
      Object.keys(commands).includes(name);

    if (command === Command.Poll && !canPoll) {
      pushNotice(POLL_REFUSED, 'error');
      return;
    }
    if (command !== undefined && !isKnown(command)) {
      pushNotice(`There is no /${command} command`, 'error');
      return;
    }
    const isMessage = command === undefined || makesMessage(command);
    const content = isMessage ? messageOf(written, reply, account) : undefined;
    if (!content && items.length === 0 && isMessage) return;

    const fragment = copyOf(editor.children);
    const typed = command === undefined ? plain : typedCommand(command, plain);
    if (items.length > 0) {
      // A command is no caption: its message comes after the files, with the reply.
      const threadId = threadFor(reply);
      if (command === undefined) {
        sendFiles(items, threadId, reply, captionOf(written, reply, account), fragment);
      } else {
        sendFiles(items, threadId, content ? undefined : reply);
        if (content) sendText({ content, fragment }, reply, false);
      }
    } else if (content) sendText({ content, fragment }, reply, true);

    if (content || items.length > 0) {
      composerSent(account, threadRootId === undefined ? roomId : undefined, typed);
      if (reply) store.set(replyAtom, undefined);
    }
    onEmptied();
    // Only now: it may lead to another place at once, to which nothing of this may come.
    if (items.length > 0) latest.current?.onSent?.(threadFor(reply));
    if (command === Command.Poll) onPoll(plain.replace(/\s+/g, ' '));
    else if (command !== undefined && !isMessage) run(command, plain, fragment);
  }, [
    store,
    draftId,
    replyAtom,
    editor,
    account,
    roomId,
    threadRootId,
    isMarkdown,
    commands,
    canPoll,
    pushNotice,
    threadFor,
    sendFiles,
    sendText,
    onEmptied,
    onPoll,
    run,
  ]);

  /**
   * Sends a sticker by itself. `reply` is what it answers, if anything. The
   * room is only told of it with `isTold`.
   */
  const sendSticker = useCallback(
    (sticker: Sticker, reply: IReplyDraft | undefined, isTold: boolean) => {
      sendText(
        { content: buildStickerSend(sticker, reply, account), eventType: 'm.sticker' },
        reply,
        isTold
      );
      if (reply) store.set(replyAtom, undefined);
    },
    [sendText, account, store, replyAtom]
  );

  return { send, sendSticker };
};
