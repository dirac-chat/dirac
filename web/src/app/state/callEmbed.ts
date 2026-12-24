import { atom } from 'jotai';
import { CallEmbed } from '../plugins/call';
import type { CallAttempt } from '../plugins/call/CallRetry';

const baseCallEmbedAtom = atom<CallEmbed | undefined>(undefined);

export const callEmbedAtom = atom<CallEmbed | undefined, [CallEmbed | undefined], void>(
  (get) => get(baseCallEmbedAtom),
  (get, set, callEmbed) => {
    const prevCallEmbed = get(baseCallEmbedAtom);
    if (callEmbed === prevCallEmbed) return;

    if (prevCallEmbed) {
      prevCallEmbed.dispose();
    }

    set(baseCallEmbedAtom, callEmbed);
  }
);

export const callChatAtom = atom<boolean>(false);

/** Retry state of the call the user last started; outlives the embeds started for it. */
export const callAttemptAtom = atom<CallAttempt | undefined>(undefined);

/**
 * The call the backend last refused, until the next call starts: its room,
 * and why (`elsewhere`: the account is in a call in another window;
 * `ended`: the call it answered is over; `relay`: the Dirac server's call
 * relay, on UDP `port`, could not be reached from this device; `replaced`:
 * somebody in the room has another identity than the one the user verified,
 * which `ReplacedInCall` asks about).
 */
export const callRefusedAtom = atom<
  | { roomId: string; reason: 'elsewhere' | 'ended' | 'relay' | 'replaced'; port?: number }
  | undefined
>(undefined);
