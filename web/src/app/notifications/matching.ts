import { ChildNode, Text, isTag, isText } from 'domhandler';
import { trimReplyFromBody } from '../utils/room';
import { sanitizeCustomHtml } from '../utils/sanitize';
import { parseNotificationHtml } from './parseHtml';
import type { KeywordMatchMode } from './types';

/** What the renderer shows in the middle of a line, with no space around it. */
const INLINE = new Set(
  'a abbr b bdi bdo cite code data del dfn em font i ins kbd mark q s samp small span strike strong sub sup time tt u var'.split(
    ' '
  )
);
/** Holds nothing that is read as part of the message. */
const UNREAD = new Set(['mx-reply', 'script', 'style']);

/**
 * Goes over what a node of a message shows as text, in order. `take` gets
 * each text with its node, and a space of no node where a block, a line
 * break or a picture parts two words.
 */
export const walkNotificationText = (
  node: ChildNode,
  take: (value: string, textNode?: Text) => void
): void => {
  if (isText(node)) {
    take(node.data, node);
    return;
  }
  if (!isTag(node) || UNREAD.has(node.name)) return;
  const parts = !INLINE.has(node.name);
  if (parts) take(' ');
  node.children.forEach((child) => walkNotificationText(child, take));
  if (parts) take(' ');
};

const normalized = (text: string): string =>
  text.normalize('NFC').split(/\s+/u).filter(Boolean).join(' ').toLowerCase();

/** The text of a message as its reader sees it, in the form words are looked for in. */
export const getNotificationText = (content: Record<string, unknown>): string => {
  if (content.format === 'org.matrix.custom.html' && typeof content.formatted_body === 'string') {
    let text = '';
    parseNotificationHtml(sanitizeCustomHtml(content.formatted_body)).forEach((node) =>
      walkNotificationText(node, (value) => {
        text += value;
      })
    );
    return normalized(text);
  }
  if (typeof content.body !== 'string') return '';
  return normalized(trimReplyFromBody(content.body.replace(/\r\n/g, '\n')));
};

const WORD = /[\p{L}\p{N}\p{M}_]/u;

// A character can take two places.
const wordEndsAt = (text: string, at: number): boolean =>
  WORD.test(Array.from(text.slice(Math.max(0, at - 2), at)).pop() ?? '');
const wordBeginsAt = (text: string, at: number): boolean => {
  const [first = ''] = text.slice(at, at + 2);
  return WORD.test(first);
};

/** Whether `needle` stands in `text` as a word or words of its own. */
export const matchesNotificationText = (text: string, needle?: string | null): boolean => {
  const words = normalized(needle ?? '');
  if (!words) return false;
  for (let at = text.indexOf(words); at !== -1; at = text.indexOf(words, at + 1)) {
    if (!wordEndsAt(text, at) && !wordBeginsAt(text, at + words.length)) return true;
  }
  return false;
};

/** The keywords a message has, each once and as it was looked for. */
export const getMatchedKeywords = (
  content: Record<string, unknown>,
  keywords: string[],
  mode: KeywordMatchMode = 'whole_word'
): string[] => {
  const wanted = new Set(keywords.map(normalized).filter(Boolean));
  if (wanted.size === 0) return [];
  const text = getNotificationText(content);
  return [...wanted].filter((keyword) =>
    mode === 'substring' ? text.includes(keyword) : matchesNotificationText(text, keyword)
  );
};
