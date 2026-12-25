import type { CallStartParams } from '../../hooks/useCallEmbed';
import type { CallPreferences } from '../../state/callPreferences';
import type { RingRef } from '../../../backend/protocol.gen';
import type { CallEmbed } from './CallEmbed';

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
export const mediaParams =
  (embed: Pick<CallEmbed, 'mediaChoices' | 'dismissedDevices'>) =>
  (params: CallStartParams): CallStartParams => ({
    ...params,
    pref: embed.mediaChoices(),
    dismissed: embed.dismissedDevices(),
  });

/**
 * The parameters of a new embed for the call `embed` runs, with the user's media choices by
 * now. One that connected goes on; one that never did is still to be started, since joining
 * it would not ring the other person of a direct chat.
 */
export const reconnectParams =
  (embed: Pick<CallEmbed, 'mediaChoices' | 'dismissedDevices' | 'connected'> | undefined) =>
  (params: CallStartParams): CallStartParams => ({
    ...(embed ? mediaParams(embed)(params) : params),
    ongoing: params.ongoing || embed?.connected === true,
  });
