import parse from 'html-dom-parser';
import { ChildNode, isTag, isText } from 'domhandler';
import { sanitizeCustomHtml } from '../utils/sanitize';
import { KeywordMatchMode } from './types';

export const blockTags = new Set([
  'blockquote',
  'caption',
  'details',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'ol',
  'p',
  'pre',
  'summary',
  'table',
  'tbody',
  'td',
  'th',
  'thead',
  'tr',
  'ul',
]);

const nodeText = (node: ChildNode): string => {
  if (isText(node)) return node.data;
  if (!isTag(node)) return '';
  if (node.name === 'br') return '\n';
  if (node.name === 'img') return node.attribs.alt ?? '';
  const text = node.children.map(nodeText).join('');
  return blockTags.has(node.name) ? `\n${text}\n` : text;
};

const normalizeText = (text: string): string =>
  text.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase();

/** Match the rendered message, never HTML attributes or Matrix reply quotations. */
export const getNotificationText = (content: Record<string, unknown>): string => {
  if (content.format === 'org.matrix.custom.html' && typeof content.formatted_body === 'string') {
    // The same sanitizer as the renderer removes scripts and mx-reply subtrees.
    return normalizeText(parse(sanitizeCustomHtml(content.formatted_body)).map(nodeText).join(''));
  }
  const body = typeof content.body === 'string' ? content.body : '';
  // Anchor at the start; ordinary quotations later in a message are not fallbacks.
  return normalizeText(body.replace(/^> <[^\r\n>]+>[^\r\n]*\r?\n(?:>[^\r\n]*\r?\n)*\r?\n/, ''));
};

export const matchesNotificationText = (
  text: string,
  query: string | null | undefined,
  mode: KeywordMatchMode = 'whole_word'
): boolean => {
  const keyword = normalizeText(query ?? '');
  if (!keyword) return false;
  if (mode === 'substring') return normalizeText(text).includes(keyword);
  const literal = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}\\p{M}_])${literal}(?![\\p{L}\\p{N}\\p{M}_])`, 'u').test(
    normalizeText(text)
  );
};

export const getMatchedKeywords = (
  content: Record<string, unknown>,
  keywords: string[],
  mode: KeywordMatchMode = 'whole_word'
): string[] => {
  const text = getNotificationText(content);
  return [...new Set(keywords.map(normalizeText).filter(Boolean))].filter((keyword) =>
    matchesNotificationText(text, keyword, mode)
  );
};
