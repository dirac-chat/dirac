import { Descendant, Editor } from 'slate';
import { EventItem, TimelineItem } from '../../../../backend/protocol.gen';
import { htmlToEditorInput, plainToEditorInput } from '../../../components/editor/input';
import { collectMentions, customHtmlEqualsPlainText } from '../../../components/editor/output';
import { formattedIfMore, textsOf } from '../../../components/editor/sentTexts';
import { getMentionContent, trimReplyFromFormattedBody } from '../../../utils/room';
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

const stringOr = <T>(value: unknown, other: T): string | T =>
  typeof value === 'string' ? value : other;

/** The words of a message that can be edited: of an attachment, its caption. */
const wordsOf = (item: EventItem): { plain: string | null; formatted: string | null } => {
  const { msgtype, body, filename, formatted_body: formatted } = messageContent(item) ?? {};
  const isCaptioned = typeof filename === 'string' && filename !== body;
  if (isMediaMsgType(msgtype) && !isCaptioned) return { plain: null, formatted: null };
  return { plain: stringOr(body, null), formatted: stringOr(formatted, null) };
};

/** What the edit box starts with. */
export const getMessageEditInitialValue = (item: EventItem, isMarkdown: boolean): Descendant[] => {
  const { plain, formatted } = wordsOf(item);
  return formatted === null
    ? plainToEditorInput(plain ?? '', isMarkdown)
    : htmlToEditorInput(formatted, isMarkdown);
};

/**
 * The same for two messages exactly if their words are. It is kept in drafts
 * over a restart, so its form has to stay.
 */
export const editedTextOf = (item: EventItem): string => {
  const { plain, formatted } = wordsOf(item);
  return JSON.stringify([plain, formatted]);
};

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

/** Whether the message says already what would be sent. */
const saysAlready = (
  item: EventItem,
  { plain, html }: ReturnType<typeof textsOf>,
  isMarkdown: boolean
): boolean => {
  const words = wordsOf(item);
  const isSame = words.formatted
    ? trimReplyFromFormattedBody(words.formatted) === html
    : words.plain === plain && customHtmlEqualsPlainText(html, plain);
  if (isSame) return true;
  // Another app may have written the same in another way.
  const untouched = textsOf(getMessageEditInitialValue(item, isMarkdown), isMarkdown);
  return untouched.plain === plain && untouched.html === html;
};

/** What an edit makes anew, or leaves to the message it replaces. */
const NOT_OF_THE_FILE: ReadonlySet<string> = new Set([
  'm.relates_to',
  'm.new_content',
  'm.mentions',
  'format',
  'formatted_body',
]);

/** An attachment with everything it had, but for its caption. */
const fileOf = (content: Content): Content =>
  Object.fromEntries(Object.entries(content).filter(([key]) => !NOT_OF_THE_FILE.has(key)));

/** What an edit sends; undefined when there is nothing to send. */
export const getMessageEdit = (
  ownUserId: string,
  item: EventItem,
  /** The editor, or what it held when Save was pressed. */
  editor: Pick<Editor, 'children'>,
  isMarkdown: boolean,
  /** Who the message answers, when the reply's target is not loaded. */
  knownReplySender?: string
): MessageEdit | undefined => {
  const content = messageContent(item);
  if (!content) return undefined;
  const isAttachment = isMediaMsgType(content.msgtype);
  const texts = textsOf(editor.children, isMarkdown);
  const { plain, html } = texts;
  if (!plain) {
    const { plain: caption, formatted } = wordsOf(item);
    if (!isAttachment || (caption === null && formatted === null)) return undefined;
  }
  if (saysAlready(item, texts, isMarkdown)) return undefined;

  const before = mentionsIn(content);
  const { users, room } = collectMentions(ownUserId, editor);
  const mentioned = new Set(users);
  const target = item.inReplyTo;
  const answered = target?.event.t === 'ready' ? target.event.event.sender : knownReplySender;
  // The box does not show whom a reply mentions.
  if (target && answered && before.users.includes(answered)) mentioned.add(answered);
  const all = Array.from(mentioned);

  return {
    content: {
      ...(isAttachment ? fileOf(content) : { msgtype: content.msgtype }),
      body: plain || stringOr(content.filename, content.body),
      ...(plain ? formattedIfMore(html, plain) : undefined),
      'm.mentions': getMentionContent(all, room),
    },
    // Nobody is told twice.
    mentions: getMentionContent(
      all.filter((userId) => !before.users.includes(userId)),
      room && !before.room
    ),
  };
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
