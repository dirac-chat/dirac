import { ChildNode, Text, hasChildren, isTag, isText } from 'domhandler';
import { sanitizeCustomHtml } from '../utils/sanitize';
import { normalForm } from '../utils/unicode';
import { KeywordMatchMode } from './types';
import { parseNotificationHtml } from './parseHtml';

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

/** Shared text stream for detection and rendering offsets, on sanitized HTML. */
export const walkNotificationText = (
  node: ChildNode,
  append: (value: string, node?: Text) => void
): void => {
  if (isText(node)) {
    append(node.data, node);
    return;
  }
  if (!hasChildren(node)) return;
  if (isTag(node)) {
    if (['mx-reply', 'script', 'style', 'textarea', 'option', 'noscript'].includes(node.name))
      return;
    if (node.name === 'br') {
      append('\n');
      return;
    }
    if (node.name === 'img') {
      append(node.attribs.alt ?? '');
      return;
    }
  }
  const block = isTag(node) && blockTags.has(node.name);
  if (block) append('\n');
  node.children.forEach((child) => walkNotificationText(child, append));
  if (block) append('\n');
};
const nodeText = (node: ChildNode): string => {
  let text = '';
  walkNotificationText(node, (value) => {
    text += value;
  });
  return text;
};

const normalizeText = (text: string): string =>
  normalForm(text, 'NFC').replace(/\s+/gu, ' ').trim().toLowerCase();

const textCache = new WeakMap<
  Record<string, unknown>,
  {
    body: unknown;
    formattedBody: unknown;
    format: unknown;
    text: string;
  }
>();

/** Match the rendered message, never HTML attributes or Matrix reply quotations. */
export const getNotificationText = (content: Record<string, unknown>): string => {
  const cached = textCache.get(content);
  if (
    cached &&
    cached.body === content.body &&
    cached.formattedBody === content.formatted_body &&
    cached.format === content.format
  )
    return cached.text;
  let text: string;
  if (content.format === 'org.matrix.custom.html' && typeof content.formatted_body === 'string') {
    // The same sanitizer as the renderer removes scripts and mx-reply subtrees.
    // Use the same DOM-independent parser on the UI thread and in index workers.
    text = normalizeText(
      parseNotificationHtml(sanitizeCustomHtml(content.formatted_body)).map(nodeText).join('')
    );
  } else {
    const body = typeof content.body === 'string' ? content.body : '';
    // Anchor at the start; ordinary quotations later in a message are not fallbacks.
    text = normalizeText(body.replace(/^> <[^\r\n>]+>[^\r\n]*\r?\n(?:>[^\r\n]*\r?\n)*\r?\n/, ''));
  }
  textCache.set(content, {
    body: content.body,
    formattedBody: content.formatted_body,
    format: content.format,
    text,
  });
  return text;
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
  if (!keywords.length) return [];
  const text = getNotificationText(content);
  return [...new Set(keywords.map(normalizeText).filter(Boolean))].filter((keyword) =>
    matchesNotificationText(text, keyword, mode)
  );
};
