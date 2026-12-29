import type { EventItem } from '../../../../backend/protocol.gen';
import { plainBodyOf } from '../../../utils/room';
import { wordsWithoutSpoilers } from '../../../utils/spoilers';
import { canEditMessage } from './messageEdit';
import { messageContent } from './messageEmojis';
import { replyDraftOf } from './replyDraft';
import { canResend, failedState, unsentState } from './sendStatus';

/** What the user may do with an item, and what does it. */
export type ItemRights = {
  canDelete?: boolean;
  hideReadReceipts?: boolean;
  showDeveloperTools?: boolean;
  canSendReaction?: boolean;
  canPinEvent?: boolean;
  pinned?: boolean;
  offersReply?: boolean;
  canToggleHiddenContent?: boolean;
  hiddenContentVisible?: boolean;
  onReactionToggle?: (itemId: string, key: string, shortcode?: string, source?: 'join') => void;
  onReply?: (item: EventItem, startThread?: boolean) => void;
  onEdit?: (item?: EventItem) => void;
  onPinToggle?: (eventId: string) => void;
  onToggleHiddenContent?: (eventId: string) => void;
};

/** Whose menu it is: a message, one of several pictures, or a line about the room. */
export type MenuKind = 'message' | 'picture' | 'event';

/** What this is about is a change of the room: nobody can take it back, or report it. */
const isRoomEvent = ({ body }: EventItem): boolean =>
  body.t === 'state' || body.t === 'membership' || body.t === 'profile';

/** The words of an item, or the name of its file; those of its formatted text where it has no plain one. */
export const wordsOf = (item: EventItem): string | undefined => {
  const { body } = item;
  if (!('content' in body)) return undefined;
  const { content } = body;
  if (!content || typeof content !== 'object' || Array.isArray(content)) return undefined;
  const plain = plainBodyOf(content);
  if (plain?.trim()) return plain;
  const { formatted_body: formatted } = messageContent(item) ?? {};
  return (typeof formatted === 'string' && wordsWithoutSpoilers(formatted)) || undefined;
};

const FILES: ReadonlySet<unknown> = new Set(['m.image', 'm.video', 'm.audio', 'm.file']);
/** Whether its words were written, and are not the name of a file alone. */
const isWritten = (item: EventItem): boolean => {
  if (item.body.t === 'sticker') return false;
  const { msgtype, filename, body } = messageContent(item) ?? {};
  return !FILES.has(msgtype) || (typeof filename === 'string' && filename !== body);
};

export const mayReply = (item: EventItem, { offersReply, onReply }: ItemRights): boolean =>
  !!offersReply && !!onReply && !!item.eventId && item.canReply && !!replyDraftOf(item);

export const mayReact = (
  item: EventItem,
  { canSendReaction, onReactionToggle }: ItemRights
): boolean => !!canSendReaction && !!onReactionToggle && !!item.eventId;

export const mayEdit = (item: EventItem, { onEdit }: ItemRights): boolean =>
  !!onEdit && canEditMessage(item);

/** What a menu offers, as the item is now. */
export const offersOf = (item: EventItem, rights: ItemRights, kind: MenuKind) => {
  const sent = !!item.eventId;
  const deleted = item.body.t === 'redacted';
  const words = wordsOf(item) !== undefined;
  const failed = !!failedState(item);
  const told = kind !== 'event';
  const removable = kind !== 'event' || !isRoomEvent(item);
  const reply = told && mayReply(item, rights);

  let cancel: 'cancel' | 'delete' | undefined;
  if (unsentState(item) || failed) cancel = failed && !sent ? 'delete' : 'cancel';
  let pin: 'pin' | 'unpin' | undefined;
  if (told && sent && rights.canPinEvent && rights.onPinToggle) {
    if (rights.pinned) pin = 'unpin';
    else if (!deleted) pin = 'pin';
  }
  let earlier: 'show' | 'hide' | undefined;
  if (kind === 'message' && sent && rights.canToggleHiddenContent && rights.onToggleHiddenContent) {
    earlier = rights.hiddenContentVisible ? 'hide' : 'show';
  }

  return {
    kind,
    item,
    sent,
    deleted,
    resend: canResend(item),
    cancel,
    react: told && mayReact(item, rights),
    reactions: told && item.reactions.length > 0,
    reply,
    thread: reply && !item.threadRoot,
    edit: told && mayEdit(item, rights),
    earlier,
    receipts: sent && !rights.hideReadReceipts,
    source: !!rights.showDeveloperTools,
    copyText: words,
    select: kind === 'message' && words && isWritten(item),
    hideMedia: told && !item.isOwn,
    pin,
    remove: removable && sent && !deleted && !!rights.canDelete,
    report: removable && sent && !item.isOwn,
  };
};
export type MenuOffers = ReturnType<typeof offersOf>;
