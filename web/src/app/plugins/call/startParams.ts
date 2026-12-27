import type { CallStartParams } from '../../hooks/useCallEmbed';
import type { CallPreferences } from '../../state/callPreferences';
import type { RingRef } from '../../../backend/protocol.gen';
import type { RunningCall } from './running';

/** The parameters of a call the user starts, joins or answers. */
export const startParams = (
  roomId: string,
  dm: boolean,
  ongoing: boolean,
  pref?: CallPreferences,
  answering?: RingRef
): CallStartParams => ({
  room: { roomId },
  dm,
  ongoing,
  pref,
  ...(answering ? { answering, launch: crypto.randomUUID() } : {}),
});

/** The backend's message when the ring a call answers no longer rings (RING_ENDED in rings.rs). */
const RING_ENDED = 'This call has ended';

/** The backend's message when a call would give its keys to somebody whose identity was replaced (REPLACED in replaced.rs). */
const REPLACED = 'someone in the room has another identity than the verified one';

/**
 * Why the backend refused to start a call, when the user is to be told: the
 * account's call in another window, the end of the call it answered, or
 * somebody in the room with another identity than the verified one.
 */
export const startRefusal = (
  error: unknown,
  answering: boolean
): 'elsewhere' | 'ended' | 'replaced' | undefined => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (code === 'conflict') return 'elsewhere';
  if (code === 'bad_request' && message === REPLACED) return 'replaced';
  if (answering && code === 'bad_request' && message === RING_ENDED) return 'ended';
  return undefined;
};

/** The same start again, with what the user chose for the media in `embed` by now. */
const mediaParams =
  (embed: Pick<RunningCall, 'mediaChoices' | 'dismissedDevices'>) =>
  (params: CallStartParams): CallStartParams => ({
    ...params,
    pref: embed.mediaChoices(),
    dismissed: embed.dismissedDevices(),
  });

/**
 * The next attempt of a start that failed, which nobody pressed anything for: what `embed` was
 * refused is off in it and not asked for again, or the user would have to answer once for each.
 */
export const nextAttemptParams =
  (embed: Pick<RunningCall, 'mediaChoices' | 'dismissedDevices' | 'refusals'>) =>
  (params: CallStartParams): CallStartParams => {
    const next = mediaParams(embed)(params);
    const refused = embed.refusals();
    return {
      ...next,
      refused,
      pref: next.pref && {
        ...next.pref,
        microphone: next.pref.microphone && !refused.audio,
        video: next.pref.video && !refused.video,
      },
    };
  };

/**
 * Whether it is a video call the user starts: also with the camera refused in the attempt before,
 * or the one that gets through would ring the other person as a voice call.
 */
export const startsVideo = ({ pref, refused }: CallStartParams): boolean =>
  pref?.video === true || refused?.video !== undefined;

/** The same start again because the user pressed for it: what was refused is asked for again. */
export const askAgain = ({ refused, ...params }: CallStartParams): CallStartParams => ({
  ...params,
  pref: params.pref && {
    ...params.pref,
    microphone: params.pref.microphone || refused?.audio !== undefined,
    video: params.pref.video || refused?.video !== undefined,
  },
});

/**
 * The parameters of a new embed for the call `embed` runs, with the user's media choices by
 * now. One that connected goes on; one that never did is still to be started, since joining
 * it would not ring the other person of a direct chat.
 */
export const reconnectParams =
  (embed: Pick<RunningCall, 'mediaChoices' | 'dismissedDevices' | 'connected'> | undefined) =>
  (params: CallStartParams): CallStartParams => {
    const again = askAgain(params);
    return {
      ...(embed ? mediaParams(embed)(again) : again),
      ongoing: params.ongoing || embed?.connected === true,
    };
  };
