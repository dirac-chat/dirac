import { IContent, MsgType, RelationType } from 'matrix-js-sdk';
import { getMentionContent } from '../../utils/room';
import type { IReplyDraft } from '../room/roomInputDrafts';
import type { MediaOutboxEntry } from './outbox';

/**
 * Turn an entry's built attachment contents into the events to send, in send
 * order, with the composer text and the reply relation placed on them.
 *
 * Where the composer text goes:
 *
 * - one file: a caption on that file. One event, the Matrix idiom, and a
 *   reply + image stays a single message (reply-triggered bots fire once).
 * - two or more files: its own `m.text` event *after* the last file. A caption
 *   lands on exactly one file, and a captioned file breaks the timeline's image
 *   compaction and sits between the images on every other client. Trailing
 *   text renders below the whole run everywhere, and a bot mentioned in it
 *   sees the files already in the room. The caller issues it in the same loop
 *   as the files, so on the wire it is one send round-trip behind the last one.
 *
 * The reply relation rides whichever event carries the text, so a reply
 * fallback quotes what was typed; with no text it stays on the first file.
 */
export const buildOutboxSendContents = (
  entry: Pick<MediaOutboxEntry, 'caption' | 'replyTo'>,
  contents: IContent[],
  ownUserId: string | null
): IContent[] => {
  const { caption, replyTo } = entry;
  const trailingText = !!caption && contents.length >= 2;
  const all: IContent[] = trailingText
    ? [...contents, { msgtype: MsgType.Text, body: '' }]
    : contents;

  let textIndex = -1;
  if (trailingText) textIndex = contents.length;
  else if (caption) textIndex = 0;
  const replyIndex = textIndex >= 0 ? textIndex : 0;

  return all.map((baseContent, index) => {
    // Always ship an `m.mentions` (empty when nothing else sets one): its
    // absence makes servers fall back to the legacy body-matching push rules,
    // which would ping people whose name happens to be in a file name.
    const content: IContent = { ...baseContent, 'm.mentions': {} };
    if (index === textIndex && caption) {
      // On a file, `filename` (set by the content builders) stays the file
      // name, so a differing `body` renders as a caption on spec-compliant
      // clients.
      content.body = caption.body;
      if (caption.formattedBody !== undefined) {
        content.format = 'org.matrix.custom.html';
        content.formatted_body = caption.formattedBody;
      }
      if (caption.mentions) {
        content['m.mentions'] = caption.mentions;
      }
    }
    if (index === replyIndex && replyTo) {
      content['m.relates_to'] = {
        'm.in_reply_to': {
          event_id: replyTo.eventId,
        },
      };
      if (!caption && replyTo.userId !== ownUserId) {
        content['m.mentions'] = getMentionContent([replyTo.userId], false);
      }
    }
    return content;
  });
};

/**
 * Build an `m.sticker` send with the same reply / thread shape as a composer
 * text send: the reply relation and the replied-to sender's mention when a
 * reply draft is open, and the thread from a thread reply draft or the open
 * thread. `m.mentions` is always set (empty when nobody is mentioned) so the
 * sticker's label never falls back to the legacy body-matching push rules.
 */
export const buildStickerSend = (
  sticker: { body: string; url: string; info: IContent },
  replyDraft: IReplyDraft | undefined,
  threadRootId: string | undefined,
  ownUserId: string | null
): { content: IContent; threadId: string | undefined } => {
  const content: IContent = {
    body: sticker.body,
    url: sticker.url,
    info: sticker.info,
    'm.mentions': getMentionContent(
      replyDraft && replyDraft.userId !== ownUserId ? [replyDraft.userId] : [],
      false
    ),
  };
  if (replyDraft) {
    content['m.relates_to'] = {
      'm.in_reply_to': {
        event_id: replyDraft.eventId,
      },
    };
  }
  const threadId =
    replyDraft?.relation?.rel_type === RelationType.Thread
      ? replyDraft.relation.event_id
      : threadRootId;
  return { content, threadId };
};
