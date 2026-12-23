import { MemberPowerTagIcon } from '../../types/matrix/room';
import { JUMBO_EMOJI_REG } from './regex';

/** The longest icon read as emoji: one is a few characters. */
const MAX_EMOJI_LENGTH = 64;

/**
 * What to show for a power tag's icon: an emoji, or the address its picture
 * has on the homeserver. None for anything else a room may have set.
 */
export const powerTagIconSrc = (
  mediaUrl: (mxc: string | undefined, size?: number) => string | undefined,
  icon: MemberPowerTagIcon | undefined
): string | undefined => {
  const key: unknown = icon?.key;
  if (typeof key !== 'string') return undefined;
  if (key.startsWith('mxc://')) return mediaUrl(key, 96) ?? '🌻';
  return key.length <= MAX_EMOJI_LENGTH && JUMBO_EMOJI_REG.test(key) ? key : undefined;
};
