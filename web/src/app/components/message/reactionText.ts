import { EMOJI_PATTERN } from '../../utils/regex';

/** Each may be followed by signs that say how it is drawn. */
const EMOJI = new RegExp(`^(?:${EMOJI_PATTERN}[\\ufe00-\\ufe0f]*)+$`);
/** Signs that show nothing, or only room. */
const NOTHING = /^[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]*$/u;

/** What a reaction without any text shows in its place. */
export const NO_TEXT = 'No text';

/**
 * What a reaction is: a picture or emoji, which its count can stand right
 * beside, words of any kind, or nothing that shows.
 */
export const reactionKind = (reaction: string): 'emoji' | 'words' | 'nothing' => {
  if (reaction.startsWith('mxc://') || EMOJI.test(reaction)) return 'emoji';
  return NOTHING.test(reaction) ? 'nothing' : 'words';
};
