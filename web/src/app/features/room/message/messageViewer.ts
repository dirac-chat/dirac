import { atom } from 'jotai';
import { MatrixEvent, Room } from 'matrix-js-sdk';
import { Thread } from 'matrix-js-sdk/lib/models/thread';
import { Relations } from 'matrix-js-sdk/lib/models/relations';
import { MessageEmoji } from './messageEmojis';

// A single "secondary" viewer (reactions / read receipts) opened from a message
// menu or a reaction chip. It is held outside the menu's React subtree, so closing
// the menu drawer (which unmounts the menu) does not unmount the viewer — letting the
// viewer *replace* the menu rather than spawn behind it. Only one is open at a
// time, so a single app-wide atom + a single renderer suffices.
export type MessageViewerState =
  | { kind: 'reactions'; room: Room; relations: Relations; initialKey?: string; touch?: boolean }
  | { kind: 'emojis'; roomId: string; emojis: MessageEmoji[] }
  | { kind: 'readReceipts'; room: Room; thread?: Thread | null; eventId: string }
  // Touch timeline disables text selection on the bubble (so long-press reliably
  // opens the menu), so snippet copying happens here: the message body in a
  // selectable, scrollable box opened from the menu.
  | { kind: 'selectText'; text: string }
  | { kind: 'source'; text: string }
  | { kind: 'report'; room: Room; mEvent: MatrixEvent }
  // Delete (redact) confirmation. Routed through here — instead of an inline
  // Overlay in the menu — so on mobile it replaces the menu drawer rather than
  // opening a modal stuck behind it.
  | { kind: 'delete'; room: Room; mEvent: MatrixEvent }
  | null;

export const messageViewerAtom = atom<MessageViewerState>(null);
