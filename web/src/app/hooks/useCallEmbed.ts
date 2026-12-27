import { createContext, useCallback, useContext, useSyncExternalStore } from 'react';
import { useAtomValue } from 'jotai';
import type { RingRef } from '../../backend/protocol.gen';
import { useAccount, useStreamLookup } from '../../backend/hooks';
import { ReadFailuresContext } from '../features/room/NoticeToasts';
import type { RefusedDevices } from '../plugins/call/CallControl';
import type { CallAttempt, CallRetry } from '../plugins/call/CallRetry';
import type { CallErrorReason } from '../plugins/call/CallTeardown';
import type { CapturedDevice } from '../plugins/call/frameDevices';
import type { RunningCall } from '../plugins/call/running';
import { startParams } from '../plugins/call/startParams';
import { callAttemptAtom, callEmbedAtom } from '../state/callEmbed';
import type { CallPreferences } from '../state/callPreferences';
import { nameInWords } from '../utils/nameInWords';

/** A call the user asked for, with all it takes to ask for it again. */
export type CallStartParams = {
  room: { roomId: string };
  /** In a direct chat a call that is started rings the other person. */
  dm: boolean;
  /** Others are in it already: it is joined rather than started. */
  ongoing: boolean;
  /** How it begins; without it as the account last left the choice. */
  pref?: CallPreferences;
  /** The devices whose refusal the user has read, in an earlier frame of the call. */
  dismissed?: CapturedDevice[];
  /**
   * What the try before was refused, when this one follows it by itself: off
   * in `pref`, and not asked for until the user turns it on.
   */
  refused?: RefusedDevices;
  /** The ring it answers, and the press of Answer it comes from. */
  answering?: RingRef;
  launch?: string;
};

const CallRetryContext = createContext<CallRetry<CallStartParams> | undefined>(undefined);
export const CallRetryContextProvider = CallRetryContext.Provider;

/** Every call starts here, and is tried again here. */
export const useCallRetry = (): CallRetry<CallStartParams> => {
  const retry = useContext(CallRetryContext);
  if (!retry) throw new Error('no calls above this component');
  return retry;
};

/** The call of this window, in whichever room it is. */
export const useCallEmbed = (): RunningCall | undefined => useAtomValue(callEmbedAtom);

/** How the tries to get into a room's call go, while that is the call of this window. */
export const useCallAttempt = (roomId: string | undefined): CallAttempt | undefined => {
  const attempt = useAtomValue(callAttemptAtom);
  return attempt && attempt.roomId === roomId ? attempt : undefined;
};

/** Reads something of a call's frame that changes while it runs. */
export const useCallState = <T extends string | boolean | undefined>(
  embed: RunningCall | undefined,
  read: (embed: RunningCall) => T
): T | undefined =>
  useSyncExternalStore(
    useCallback(
      (listener: () => void) => embed?.onStateChange(listener) ?? (() => undefined),
      [embed]
    ),
    () => embed && read(embed)
  );

export const useCallError = (embed: RunningCall | undefined): CallErrorReason | undefined =>
  useCallState(embed, ({ error }) => error);

const TROUBLE = 'call';

/**
 * Says at the foot of any page what became of a room's call, as `the call in
 * Harbor Plans …`; without words it takes back what it said last.
 */
export const useCallTrouble = () => {
  const report = useContext(ReadFailuresContext);
  const roomOf = useStreamLookup('rooms', {}, useAccount());
  return useCallback(
    (roomId?: string, sayOf?: (room: string | undefined) => string) => {
      const name = roomId && roomOf(roomId)?.name;
      report(TROUBLE, sayOf ? { message: sayOf(name ? nameInWords(name) : undefined) } : undefined);
    },
    [report, roomOf]
  );
};
export const COULD_NOT_START = (room: string | undefined) =>
  `Couldn’t connect to the call${room ? ` in ${room}` : ''}. Try again in a moment.`;

/** Starts or joins the call of a room, for a direct chat (`dm`) as one that rings. */
export const useCallStart = (dm = false) => {
  const retry = useCallRetry();
  const trouble = useCallTrouble();
  return useCallback(
    (roomId: string, ongoing: boolean, pref?: CallPreferences, answering?: RingRef) => {
      try {
        retry.start(startParams(roomId, dm, ongoing, pref, answering));
      } catch {
        trouble(roomId, COULD_NOT_START);
      }
    },
    [retry, trouble, dm]
  );
};
