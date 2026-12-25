import { EMOJI_PATTERN } from './emojiPattern';

export { EMOJI_PATTERN };

/** A text as a part of a pattern that finds just that text. */
export const sanitizeForRegex = (text: string): string =>
  text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

/**
 * A text of up to ten emoji or `:shortcodes:` and spaces. What is found in a
 * place stays found when what follows is none: no other way is tried for it.
 */
export const JUMBO_EMOJI_REG = new RegExp(
  `^(?:(?=((?:${EMOJI_PATTERN}|:[^:\\n]+:)[\\ufe00-\\ufe0f\\s]*))\\1){1,10}$`
);

/** Addresses of the web up to a bracket that closes, without the signs that end their sentence. */
export const URL_REG = /https?:\/\/[^\s)]*[^\s.,:;!?/()[\]]/g;

/** An emoji as its group. A match without the group is an address, to be passed over whole. */
export const ADDRESS_OR_EMOJI_REG_G = new RegExp(
  `(?:https?|ftp|mailto|magnet)://\\S*|(${EMOJI_PATTERN})`,
  'g'
);
