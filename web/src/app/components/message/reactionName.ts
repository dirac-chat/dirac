import { getHexcodeForEmoji, getShortcodeFor } from '../../plugins/emoji';

/** What a reaction is called in a sentence: as it was sent, else the emoji's own name, else its key. */
export const reactionName = (key: string, shortcode?: string): string =>
  shortcode || getShortcodeFor(getHexcodeForEmoji(key)) || key;
