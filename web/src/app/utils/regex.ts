import { EMOJI_PATTERN } from './emojiPattern';

export { EMOJI_PATTERN };

/** A text as a part of a pattern that finds just that text. */
export const sanitizeForRegex = (text: string): string =>
  text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

/**
 * One to ten emoji or `:shortcodes:` and nothing else. The one that is found
 * in a place is not looked for in another way when what follows is none.
 */
export const JUMBO_EMOJI_REG = new RegExp(
  `^(?:(?=((?:${EMOJI_PATTERN}|:[^:\\n]+:)[\\ufe00-\\ufe0f\\s]*))\\1){1,10}$`
);

/** Addresses of the web up to a bracket that closes, without the signs that end their sentence. */
export const URL_REG = /https?:\/\/[^\s)]*[^\s.,:;!?/()[\]]/g;

/** Addresses, so that nothing is found within one, and as the first group emoji. */
export const ADDRESS_OR_EMOJI_REG_G = new RegExp(
  `(?:https?|ftp|mailto|magnet)://\\S*|(${EMOJI_PATTERN})`,
  'g'
);
