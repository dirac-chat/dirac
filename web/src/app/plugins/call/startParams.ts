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

/**
 * Why the backend refused to start a call, when the user is to be told: the
 * account's call in another window, or the end of the call it answered.
 */
export const startRefusal = (
  error: unknown,
  answering: boolean
): 'elsewhere' | 'ended' | undefined => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (code === 'conflict') return 'elsewhere';
  if (answering && code === 'bad_request' && message === RING_ENDED) return 'ended';
  return undefined;
};

/** The same start again, with what the user chose for the media in `embed` by now. */
export const mediaParams =
  (embed: Pick<CallEmbed, 'mediaChoices'>) =>
  (params: CallStartParams): CallStartParams => ({ ...params, pref: embed.mediaChoices() });

/**
 * The parameters of a new embed for the call `embed` runs, with the user's media choices by
 * now. One that connected goes on; one that never did is still to be started, since joining
 * it would not ring the other person of a direct chat.
 */
export const reconnectParams =
  (embed: Pick<CallEmbed, 'mediaChoices' | 'connected'> | undefined) =>
  (params: CallStartParams): CallStartParams => ({
    ...params,
    ongoing: params.ongoing || embed?.connected === true,
    pref: embed ? embed.mediaChoices() : params.pref,
  });
