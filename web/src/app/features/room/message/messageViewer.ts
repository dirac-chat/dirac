import { createContext, useContext } from 'react';
import { atom } from 'jotai';
import { EventItem, Focus, TimelineItem, TimelineParams } from '../../../../backend/protocol.gen';
import { MessageEmoji } from './messageEmojis';

// A single "secondary" viewer (reactions / read receipts) opened from a message
// menu or a reaction chip. It is held outside the menu's React subtree, so closing
// the menu drawer (which unmounts the menu) does not unmount the viewer — letting the
// viewer *replace* the menu rather than spawn behind it.
export type MessageViewerState =
  | { kind: 'reactions'; roomId: string; item: EventItem; initialKey?: string; touch?: boolean }
  | { kind: 'emojis'; roomId: string; emojis: MessageEmoji[]; sticker?: boolean }
  | { kind: 'readReceipts'; roomId: string; focus: Focus; item: EventItem }
  // Touch timeline disables text selection on the bubble (so long-press reliably
  // opens the menu), so snippet copying happens here: the message body in a
  // selectable, scrollable box opened from the menu.
  | { kind: 'selectText'; text: string }
  | { kind: 'source'; roomId: string; item: EventItem }
  | { kind: 'report'; roomId: string; eventId: string }
  // Delete (redact) confirmation. Routed through here — instead of an inline
  // Overlay in the menu — so on mobile it replaces the menu drawer rather than
  // opening a modal stuck behind it.
  | { kind: 'delete'; roomId: string; focus: Focus; showHidden: boolean; item: EventItem }
  | null;

export const createMessageViewerAtom = () => atom<MessageViewerState>(null);
export const MessageViewerContext = createContext(createMessageViewerAtom());
export const useMessageViewerAtom = () => useContext(MessageViewerContext);

/**
 * The message a window was opened for, among `items`: by its event ID, as a
 * backend that started anew gives it another item.
 */
export const sameMessage = (
  items: ReadonlyArray<TimelineItem>,
  { id, eventId }: EventItem
): EventItem | undefined =>
  items.find(
    (entry): entry is TimelineItem & EventItem =>
      entry.kind === 'event' && (eventId ? entry.eventId === eventId : entry.id === id)
  );

/** The timeline whose messages the viewer is opened from. */
export const ViewedTimelineContext = createContext<TimelineParams | null>(null);
