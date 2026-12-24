import { htmlToDOM, DOMNode } from 'html-react-parser';
import { isTag } from 'domhandler';
import { EventItem } from '../../../../backend/protocol.gen';
import { trimReplyFromFormattedBody } from '../../../utils/room';
import { sanitizeCustomHtml } from '../../../utils/sanitize';
import { MATRIX_SPOILER_PROPERTY_NAME } from '../../../../types/matrix/common';
import type { Seen } from '../../own-pack/ownPictures';

export type MessageEmoji = Omit<Seen, 'kind'>;

/** The content a message shows, when it is one. */
export const messageContent = (item: EventItem): Record<string, unknown> | undefined => {
  const { body } = item;
  if (body.t !== 'message' && body.t !== 'sticker') return undefined;
  const { content } = body;
  return content && typeof content === 'object' && !Array.isArray(content)
    ? (content as Record<string, unknown>)
    : undefined;
};

/** The sticker an event is, unless it was sent encrypted: a pack is not. */
export const stickerOf = (item: EventItem): MessageEmoji | undefined => {
  if (item.body.t !== 'sticker') return undefined;
  const content = messageContent(item) ?? {};
  const { url, body, file } = content;
  if (file || typeof url !== 'string' || !url.startsWith('mxc://')) return undefined;
  return {
    mxc: url,
    shortcode: typeof body === 'string' ? body : '',
    senderId: item.sender,
    markedAsSpoiler: content[MATRIX_SPOILER_PROPERTY_NAME] === true,
  };
};

/**
 * What a reply to `item` quotes: its event type and content, for a message,
 * a sticker, a poll and the end of a poll. `undefined` for anything else.
 */
export const quotedEvent = (
  item: EventItem
): { eventType: string; content: Record<string, unknown> } | undefined => {
  const { body } = item;
  if (body.t !== 'message' && body.t !== 'sticker' && body.t !== 'poll' && body.t !== 'pollEnd') {
    return undefined;
  }
  const { content } = body;
  return {
    eventType: body.t === 'sticker' ? 'm.sticker' : body.eventType,
    content:
      content && typeof content === 'object' && !Array.isArray(content)
        ? (content as Record<string, unknown>)
        : {},
  };
};

export function getMessageEmojis(item: EventItem): MessageEmoji[] {
  const content = messageContent(item);
  if (
    !content ||
    content.format !== 'org.matrix.custom.html' ||
    typeof content.formatted_body !== 'string'
  ) {
    return [];
  }

  const emojis = new Map<string, MessageEmoji>();
  const visit = (nodes: DOMNode[]) => {
    nodes.forEach((node) => {
      // By type, not class: the browser build of html-dom-parser makes its
      // nodes with its own copy of domhandler, so `instanceof Element` fails.
      if (!isTag(node)) return;
      const { src, alt, title } = node.attribs;
      if (node.name === 'img' && 'data-mx-emoticon' in node.attribs && src?.startsWith('mxc://')) {
        if (!emojis.has(src)) {
          emojis.set(src, { mxc: src, shortcode: (alt || title || '').replace(/^:|:$/g, '') });
        }
      }
      visit(node.children as DOMNode[]);
    });
  };
  visit(htmlToDOM(sanitizeCustomHtml(trimReplyFromFormattedBody(content.formatted_body))));
  return [...emojis.values()];
}
