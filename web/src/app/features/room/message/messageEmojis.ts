import { Element, htmlToDOM, DOMNode } from 'html-react-parser';
import { MatrixEvent, Room } from 'matrix-js-sdk';
import { getEditedEvent, trimReplyFromFormattedBody } from '../../../utils/room';
import { sanitizeCustomHtml } from '../../../utils/sanitize';

export type MessageEmoji = { mxc: string; shortcode: string };

export function getMessageEmojis(room: Room, mEvent: MatrixEvent): MessageEmoji[] {
  if (mEvent.isRedacted()) return [];
  const eventId = mEvent.getId();
  const timeline = eventId ? room.getTimelineForEvent(eventId) : undefined;
  const edit =
    eventId && timeline ? getEditedEvent(eventId, mEvent, timeline.getTimelineSet()) : undefined;
  const content = edit?.getContent()['m.new_content'] ?? mEvent.getContent();
  if (content.format !== 'org.matrix.custom.html' || typeof content.formatted_body !== 'string') {
    return [];
  }

  const emojis = new Map<string, MessageEmoji>();
  const visit = (nodes: DOMNode[]) => {
    nodes.forEach((node) => {
      if (!(node instanceof Element)) return;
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
