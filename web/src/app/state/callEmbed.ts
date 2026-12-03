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
 * The room of the call the backend last refused because the account is in a
 * call in another window, until the next call starts.
 */
export const callRefusedAtom = atom<string | undefined>(undefined);
