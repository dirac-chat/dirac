import { Descendant, Editor } from 'slate';
import {
  collectMentions,
  customHtmlEqualsPlainText,
  toMatrixCustomHTML,
  toPlainText,
  trimCustomHtml,
} from '../../../components/editor/output';
import { htmlToEditorInput, plainToEditorInput } from '../../../components/editor/input';
import { getMentionContent, trimReplyFromFormattedBody } from '../../../utils/room';
import { EventItem, TimelineItem } from '../../../../backend/protocol.gen';
import { messageContent } from './messageEmojis';

type Content = Record<string, unknown>;
type Mentions = { user_ids?: string[]; room?: boolean };

const MEDIA_MSGTYPES: ReadonlySet<string> = new Set(['m.image', 'm.video', 'm.audio', 'm.file']);

const isMediaMsgType = (msgtype: unknown): boolean =>
  typeof msgtype === 'string' && MEDIA_MSGTYPES.has(msgtype);

/**
 * Whether the user can edit the message: one of theirs that the homeserver
 * has, or one still on its way (the send queue sends it edited, or sends the
 * edit right after it). An attachment still on its way is the exception: its
 * upload holds it, and the queue cannot change it, so it waits to be sent.
 */
export const canEditMessage = (item: EventItem): boolean => {
  if (!item.isOwn || !item.editable || item.body.t !== 'message') return false;
  if (item.eventId) return true;
  return !isMediaMsgType((item.body.content as Content | null)?.msgtype);
};

/**
 * The message the up arrow edits: the newest one the user can edit, also
 * while it is still on its way, never an older one because the newest has
 * not been sent yet.
 */
export const newestEditable = (items: readonly TimelineItem[]): EventItem | undefined => {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const entry = items[index];
    if (entry.kind === 'event' && canEditMessage(entry)) return entry;
  }
  return undefined;
};

/**
 * The editable text of a message. For text messages that's the body. For media
 * messages (MSC2530) it's the caption, which only exists when `filename` is
 * present and differs from `body`; a bare attachment has no caption, so editing
 * starts from an empty editor (letting the user add one).
 */
const getEditableText = (content: Content): [string | undefined, string | undefined] => {
  const { body, formatted_body: customHtml, filename } = content;
  if (isMediaMsgType(content.msgtype)) {
    const hasCaption = typeof filename === 'string' && filename !== body;
    if (!hasCaption) return [undefined, undefined];
  }
  return [
    typeof body === 'string' ? body : undefined,
    typeof customHtml === 'string' ? customHtml : undefined,
  ];
};

/**
 * Editor fragment to seed when starting to edit a message — its current body,
 * rendered through the same markdown/html path the composer uses.
 */
export const getMessageEditInitialValue = (item: EventItem, isMarkdown: boolean): Descendant[] => {
  const [body, customHtml] = getEditableText(messageContent(item) ?? {});

  return typeof customHtml === 'string'
    ? htmlToEditorInput(customHtml, isMarkdown)
    : plainToEditorInput(typeof body === 'string' ? body : '', isMarkdown);
};

type SentText = { plainText: string; customHtml: string };

/** What a document is sent as. */
const sentText = (document: Descendant[], isMarkdown: boolean): SentText => ({
  plainText: toPlainText(document, isMarkdown).trim(),
  customHtml: trimCustomHtml(
    toMatrixCustomHTML(document, {
      allowTextFormatting: true,
      allowBlockMarkdown: isMarkdown,
      allowInlineMarkdown: isMarkdown,
    })
  ),
});

/** What an edit of the message starts from: it tells whether the message was changed since. */
export const editedTextOf = (item: EventItem): string =>
  JSON.stringify(getEditableText(messageContent(item) ?? {}));

/** What an edit sends: the new content, and who the edit itself notifies. */
export type MessageEdit = {
  content: Content;
  mentions: Mentions;
};

/**
 * Who the message being edited answers. A replied-to message that is not
 * loaded is asked for (`fetchEvent`, the raw event), so that the reply's
 * mention survives the edit.
 */
export const replySenderOf = async (
  item: EventItem,
  fetchEvent: (eventId: string) => Promise<unknown>
): Promise<string | undefined> => {
  const target = item.inReplyTo;
  if (!target) return undefined;
  if (target.event.t === 'ready') return target.event.event.sender;
  const sender = ((await fetchEvent(target.eventId)) as { sender?: unknown } | null)?.sender;
  if (typeof sender !== 'string' || sender.length === 0) {
    throw new Error('The reply target has no available sender');
  }
  return sender;
};

/** Who a message mentions, as its content says. */
const mentionsIn = (content: Content | undefined): { users: string[]; room: boolean } => {
  const mentions = content?.['m.mentions'] as { user_ids?: unknown; room?: unknown } | null;
  const users: unknown[] = Array.isArray(mentions?.user_ids) ? mentions.user_ids : [];
  return {
    users: users.filter((userId): userId is string => typeof userId === 'string'),
    room: mentions?.room === true,
  };
};

/**
 * Builds the new content of an edited message from the current editor state.
 * Returns `undefined` when the message is empty or unchanged, in which case
 * no edit should be sent.
 */
export const getMessageEdit = (
  ownUserId: string,
  item: EventItem,
  /** The editor, or what it held when Save was pressed. */
  editor: Pick<Editor, 'children'>,
  isMarkdown: boolean,
  /** Who the message answers, when the reply's target is not loaded. */
  knownReplySender?: string
): MessageEdit | undefined => {
  const { plainText, customHtml } = sentText(editor.children, isMarkdown);

  const latestContent = messageContent(item) ?? {};
  const isMedia = isMediaMsgType(latestContent.msgtype);

  const [prevBody, prevCustomHtml] = getEditableText(latestContent);
  const prevMentions = mentionsIn(latestContent);

  // A text message can't be emptied; a media caption can (revert to bare media).
  if (plainText === '' && !isMedia) return undefined;
  if (prevBody !== undefined) {
    if (prevCustomHtml && trimReplyFromFormattedBody(prevCustomHtml) === customHtml) {
      return undefined;
    }
    if (
      !prevCustomHtml &&
      prevBody === plainText &&
      customHtmlEqualsPlainText(customHtml, plainText)
    ) {
      return undefined;
    }
    // Another app may have written the same in another way than it is sent here.
    const opened = sentText(getMessageEditInitialValue(item, isMarkdown), isMarkdown);
    if (opened.plainText === plainText && opened.customHtml === customHtml) return undefined;
  } else if (plainText === '') {
    // Bare media with an empty editor — nothing to change.
    return undefined;
  }

  const mentionData = collectMentions(ownUserId, editor);
  // The reply relation survives an edit, but its implicit recipient has no
  // mention node in the editor. Preserve an existing reply mention without
  // turning a previously silent reply into a ping.
  const replyTarget = item.inReplyTo?.event;
  const replySender = replyTarget?.t === 'ready' ? replyTarget.event.sender : knownReplySender;
  if (replySender && prevMentions.users.includes(replySender)) {
    mentionData.users.add(replySender);
  }
  const mMentions = getMentionContent(Array.from(mentionData.users), mentionData.room);
  // The replacement describes all current mentions; the edit itself only
  // notifies newly mentioned users (or a newly added room mention).
  const editMentions = getMentionContent(
    Array.from(mentionData.users).filter((userId) => !prevMentions.users.includes(userId)),
    mentionData.room && !prevMentions.room
  );

  let newContent: Content;
  if (isMedia) {
    // Preserve the attachment (url/file/info/filename/spoiler…) and replace only
    // the caption — the edit must not drop the media or it would corrupt the event.
    const base: Content = { ...latestContent };
    delete base['m.relates_to'];
    delete base['m.new_content'];
    delete base.format;
    delete base.formatted_body;
    delete base['m.mentions'];
    newContent = base;
    if (plainText === '') {
      // Cleared caption: body falls back to the filename so it renders bare again.
      newContent.body =
        typeof latestContent.filename === 'string' ? latestContent.filename : latestContent.body;
    } else {
      newContent.body = plainText;
      if (!customHtmlEqualsPlainText(customHtml, plainText)) {
        newContent.format = 'org.matrix.custom.html';
        newContent.formatted_body = customHtml;
      }
    }
    newContent['m.mentions'] = mMentions;
  } else {
    newContent = {
      msgtype: latestContent.msgtype,
      body: plainText,
    };
    newContent['m.mentions'] = mMentions;
    if (!customHtmlEqualsPlainText(customHtml, plainText)) {
      newContent.format = 'org.matrix.custom.html';
      newContent.formatted_body = customHtml;
    }
  }

  return { content: newContent, mentions: editMentions };
};

/** Raised when a save was aborted before it was handed to the backend. */
export class EditAborted extends Error {
  constructor() {
    super('Edit canceled');
    this.name = 'EditAborted';
  }
}

/** Fails as soon as the save is aborted, whatever it waits for. */
const abortOf = (signal: AbortSignal): Promise<never> =>
  new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new EditAborted()), { once: true });
  });

export type SaveEditOptions = {
  ownUserId: string;
  item: EventItem;
  /** What the editor held when Save was pressed. */
  children: Descendant[];
  isMarkdown: boolean;
  /** Aborts the save, until it is handed to the backend. */
  signal: AbortSignal;
  /** The raw event of a reply's target that is not loaded. */
  fetchEvent: (eventId: string) => Promise<unknown>;
  /** Called when the edit is handed to the backend: it can no longer be aborted. */
  onHandOver: () => void;
  sendEdit: (edit: MessageEdit) => Promise<unknown>;
};

/**
 * Saves an edit as v1.9.3 did: from the content captured when Save was
 * pressed, never from the editor after a wait. An edit that changes nothing
 * ends at once. Before the edit is handed to the backend the save waits only
 * for the sender of a reply's target that is not loaded (for the reply's
 * mention, which v1.9.3 found in its local cache), and an abort (Cancel,
 * Escape, leaving the editor) ends it with `EditAborted`, sending nothing.
 * Returns whether an edit was sent.
 */
export const saveMessageEdit = async ({
  ownUserId,
  item,
  children,
  isMarkdown,
  signal,
  fetchEvent,
  onHandOver,
  sendEdit,
}: SaveEditOptions): Promise<boolean> => {
  const snapshot = { children };
  if (signal.aborted) throw new EditAborted();
  let edit = getMessageEdit(ownUserId, item, snapshot, isMarkdown);
  if (!edit) return false;

  const target = item.inReplyTo;
  if (target && target.event.t !== 'ready' && mentionsIn(messageContent(item)).users.length > 0) {
    const replySender = await Promise.race([
      replySenderOf(item, fetchEvent),
      abortOf(signal),
    ]).catch((error: unknown) => {
      if (signal.aborted) throw new EditAborted();
      throw error;
    });
    if (signal.aborted) throw new EditAborted();
    edit = getMessageEdit(ownUserId, item, snapshot, isMarkdown, replySender);
    if (!edit) return false;
  }
  onHandOver();
  await sendEdit(edit);
  return true;
};
