import { atom } from 'jotai';
import { Room } from 'matrix-js-sdk';
import { Thread } from 'matrix-js-sdk/lib/models/thread';
import { Relations } from 'matrix-js-sdk/lib/models/relations';

// A single "secondary" viewer (reactions / read receipts) opened from a message
// menu. It is held here, outside the menu's React subtree, so that closing the
// menu drawer (which unmounts the menu) does not unmount the viewer — letting the
// viewer *replace* the menu rather than spawn behind it. Only one is open at a
// time, so a single app-wide atom + a single renderer suffices.
export type MessageViewerState =
  | { kind: 'reactions'; room: Room; relations: Relations }
  | { kind: 'readReceipts'; room: Room; thread?: Thread | null; eventId: string }
  // Touch timeline disables text selection on the bubble (so long-press reliably
  // opens the menu), so snippet copying happens here: the message body in a
  // selectable, scrollable box opened from the menu.
  | { kind: 'selectText'; text: string }
  | null;

export const messageViewerAtom = atom<MessageViewerState>(null);
