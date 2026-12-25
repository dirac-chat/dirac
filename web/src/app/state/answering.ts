import { atom } from 'jotai';
import type { RingRef } from '../../backend/protocol.gen';

/** A press of Voice or Video on the card of a ring. */
export type Answer = {
  account: string;
  ring: RingRef;
  video: boolean;
  /** The answer opens the account at the room, as another one was on the screen. */
  switches: boolean;
};

const answerAtom = atom<Answer | undefined>(undefined);

/** The answer waiting for its account's client, which joins the call. */
export const answeringAtom = atom<Answer | undefined, [Answer | undefined], void>(
  (get) => get(answerAtom),
  (_, set, answer) => set(answerAtom, answer)
);

/** Takes the answer that waits for `account`, once. */
export const takeAnswerAtom = atom<null, [string], Answer | undefined>(
  null,
  (get, set, account) => {
    const answer = get(answerAtom);
    if (answer?.account !== account) return undefined;
    set(answerAtom, undefined);
    return answer;
  }
);
