import { ChildNode, isTag } from 'domhandler';
import { parseMatrixToUser } from '../plugins/matrix-to';
import { getMatchedKeywords } from './matching';
import { sanitizeCustomHtml } from '../utils/sanitize';
import { parseNotificationHtml } from './parseHtml';

/** Explicit metadata is authoritative; legacy clients can use an exact Matrix user link. */
export const hasExplicitUserMention = (
  content: Record<string, unknown>,
  userId: string
): boolean => {
  if (!userId) return false;
  const mentions = content['m.mentions'];
  if (mentions && typeof mentions === 'object') {
    const ids = (mentions as { user_ids?: unknown }).user_ids;
    return Array.isArray(ids) && ids.includes(userId);
  }
  if (
    content.format !== 'org.matrix.custom.html' ||
    typeof content.formatted_body !== 'string' ||
    !/<a\s/i.test(content.formatted_body)
  )
    return false;
  const visit = (node: ChildNode): boolean => {
    if (!isTag(node) || ['mx-reply', 'pre', 'code'].includes(node.name)) return false;
    if (node.name === 'a' && parseMatrixToUser(node.attribs.href ?? '') === userId) return true;
    return node.children.some(visit);
  };
  return parseNotificationHtml(sanitizeCustomHtml(content.formatted_body)).some(visit);
};

export const matchesRecentMention = (
  content: Record<string, unknown>,
  userId: string,
  names: string[] = []
): boolean =>
  hasExplicitUserMention(content, userId) || getMatchedKeywords(content, names).length > 0;
