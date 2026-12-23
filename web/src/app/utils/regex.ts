/** A text as a part of a pattern that finds just that text. */
export const sanitizeForRegex = (text: string): string =>
  text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

// Emoji, written as UTF-16 so that they also stand in patterns without the `u`
// flag. Whole blocks of pictures are taken, so that new ones need no change.
const TONE = '\\ud83c[\\udffb-\\udfff]';
const PICTURE = [
  '\\ud83c[\\udc04\\udccf\\udd70\\udd71\\udd7e\\udd7f\\udd8e\\udd91-\\udd9a\\ude01\\ude02\\ude1a\\ude2f\\ude32-\\ude3a\\ude50\\ude51\\udf00-\\udfff]',
  '\\ud83d[\\udc00-\\ude4f\\ude80-\\udeff\\udfe0-\\udfeb\\udff0]',
  '\\ud83e[\\udd0c-\\uddff\\ude70-\\udeff]',
  // Older signs that are pictures, unless they ask to be text.
  '[\\u231a\\u231b\\u23e9-\\u23ec\\u23f0\\u23f3\\u25fd\\u25fe\\u2600-\\u2604\\u260e\\u2611\\u2614\\u2615\\u2618\\u261d\\u2620\\u2622\\u2623\\u2626\\u262a\\u262e\\u262f\\u2638-\\u263a\\u2640\\u2642\\u2648-\\u2653\\u265f\\u2660\\u2663\\u2665\\u2666\\u2668\\u267b\\u267e\\u267f\\u2692-\\u2697\\u2699\\u269b\\u269c\\u26a0\\u26a1\\u26a7\\u26aa\\u26ab\\u26b0\\u26b1\\u26bd\\u26be\\u26c4\\u26c5\\u26c8\\u26ce\\u26cf\\u26d1\\u26d3\\u26d4\\u26e9\\u26ea\\u26f0-\\u26f5\\u26f7-\\u26fa\\u26fd\\u2702\\u2705\\u2708-\\u270d\\u270f\\u2712\\u2714\\u2716\\u271d\\u2721\\u2728\\u2733\\u2734\\u2744\\u2747\\u274c\\u274e\\u2753-\\u2755\\u2757\\u2763\\u2764\\u2795-\\u2797\\u27b0\\u27bf\\u2b1b\\u2b1c\\u2b50\\u2b55](?!\\ufe0e)',
  // Signs that are text, unless they ask to be pictures.
  '[\\xa9\\xae\\u203c\\u2049\\u2122\\u2139\\u2194-\\u2199\\u21a9\\u21aa\\u2328\\u23cf\\u23ed-\\u23ef\\u23f1\\u23f2\\u23f8-\\u23fa\\u24c2\\u25aa\\u25ab\\u25b6\\u25c0\\u25fb\\u25fc\\u27a1\\u2934\\u2935\\u2b05-\\u2b07\\u3030\\u303d\\u3297\\u3299](?=\\ufe0f)',
].join('|');
const PERSON_OR_THING = `(?:${PICTURE})(?:${TONE}|\\ufe0f)?(?!${TONE}|\\ufe0f)`;
const FLAG = '\\ud83c[\\udde6-\\uddff]\\ud83c[\\udde6-\\uddff]';
const REGION_FLAG = '\\ud83c\\udff4(?:\\udb40[\\udc20-\\udc7f])+';
const KEYCAP = '[0-9#*]\\ufe0f?\\u20e3';

/** One emoji, also of several joined ones, as the source of a pattern. */
export const EMOJI_PATTERN = `(?:${FLAG}|${REGION_FLAG}|${KEYCAP}|${PERSON_OR_THING}(?:\\u200d${PERSON_OR_THING})*)`;

/** One to ten emoji or `:shortcodes:` and nothing else. */
export const JUMBO_EMOJI_REG = new RegExp(`^(?:(?:${EMOJI_PATTERN}|:[^:\\r\\n]+:)\\s*){1,10}$`);

/**
 * Addresses of the web, without the punctuation that ends their sentence. A
 * bracket at the end is part of one when it is opened in it.
 */
export const URL_REG = /https?:\/\/\S*(?:[^\s.,:;!?'"()[\]{}<>]|\([^\s()]*\))/gi;

/** Addresses, so that nothing is found within one, and as the first group emoji. */
export const ADDRESS_OR_EMOJI_REG_G = new RegExp(`https?://\\S+|(${EMOJI_PATTERN})`, 'gi');
