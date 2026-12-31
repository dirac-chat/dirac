import { atom } from 'jotai';
import type { RoomSummary } from '../../backend/protocol.gen';
import type { CallAttempt } from '../plugins/call/CallRetry';
import type { RunningCall } from '../plugins/call/running';
import { isCallRoom } from './rooms';

const runningAtom = atom<RunningCall | undefined>(undefined);

/**
 * The call of this window, if it is in one. A new one takes the place of the
 * old one at once, so nobody sees a moment without a call in between.
 */
export const callEmbedAtom = atom(
  (get) => get(runningAtom),
  (get, set, embed: RunningCall | undefined) => {
    const before = get(runningAtom);
    if (before === embed) return;
    set(runningAtom, embed);
    before?.dispose();
  }
);

/** How the tries to get into that call go. */
export const callAttemptAtom = atom<CallAttempt | undefined>(undefined);

/** Where the open room has a place for its call, which the frame then lies over. */
export const callPlaceAtom = atom<HTMLElement | null>(null);

/** The row of buttons of the open room's call, or what stands in its place: see `useCallRowInSight`. */
export const callRowAtom = atom<HTMLElement | null>(null);

/** How high the bar at the foot is while it is there only because that row is not in sight, in px. */
export const callFootAtom = atom(0);

/** Whether the chat of the call's room is open: one choice for every call. */
export const callChatAtom = atom(false);

/**
 * Opens the chat for a message or a thread of the room that is asked for: a
 * room that shows its call shows its messages nowhere else. Answers whether
 * that is so: what stands in the chat's place then has to go.
 */
export const showInCallChatAtom = atom(null, (get, set, room: RoomSummary | undefined) => {
  const inChat = !!room && (isCallRoom(room) || get(runningAtom)?.roomId === room.roomId);
  if (inChat) set(callChatAtom, true);
  return inChat;
});

/**
 * The room whose call the user asked for and did not get, and why: the
 * account is in a call elsewhere, the call was over, the Dirac server's call
 * relay could not be reached (on that UDP port), or somebody in the room has
 * another identity than the one the user verified (`ReplacedInCall` asks).
 */
type CallRefused = {
  roomId: string;
  reason: 'elsewhere' | 'ended' | 'relay' | 'replaced';
  port?: number;
};

export const callRefusedAtom = atom<CallRefused | undefined>(undefined);
