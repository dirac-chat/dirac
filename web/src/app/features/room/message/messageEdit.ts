import { Descendant, Editor } from 'slate';
import { IContent, IMentions, MatrixClient, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import {
  customHtmlEqualsPlainText,
  getMentions,
  htmlToEditorInput,
  plainToEditorInput,
  toMatrixCustomHTML,
  toPlainText,
  trimCustomHtml,
} from '../../../components/editor';
import { getEditedEvent, getMentionContent, trimReplyFromFormattedBody } from '../../../utils/room';

/**
 * Resolve the most recent body / formatted body / mentions for an editable
 * message, following any prior edit (`m.new_content`).
 */
const getPrevBodyAndFormattedBody = (
  room: Room,
  mEvent: MatrixEvent
): [string | undefined, string | undefined, IMentions | undefined] => {
  const evtId = mEvent.getId()!;
  const evtTimeline = room.getTimelineForEvent(evtId);
  const editedEvent = evtTimeline && getEditedEvent(evtId, mEvent, evtTimeline.getTimelineSet());

  const content: IContent = editedEvent?.getContent()['m.new_content'] ?? mEvent.getContent();
  const { body, formatted_body: customHtml }: Record<string, unknown> = content;
  const mMentions: IMentions | undefined = content['m.mentions'];

  return [
    typeof body === 'string' ? body : undefined,
    typeof customHtml === 'string' ? customHtml : undefined,
    mMentions,
  ];
};

/**
 * Editor fragment to seed when starting to edit a message — its current body,
 * rendered through the same markdown/html path the composer uses.
 */
export const getMessageEditInitialValue = (
  room: Room,
  mEvent: MatrixEvent,
  isMarkdown: boolean
): Descendant[] => {
  const [body, customHtml] = getPrevBodyAndFormattedBody(room, mEvent);

  return typeof customHtml === 'string'
    ? htmlToEditorInput(customHtml, isMarkdown)
    : plainToEditorInput(typeof body === 'string' ? body : '', isMarkdown);
};

/**
 * Build the `m.replace` content for an edited message from the current editor
 * state. Returns `undefined` when the message is empty or unchanged, in which
 * case no edit should be sent.
 */
export const getMessageEditContent = (
  mx: MatrixClient,
  room: Room,
  roomId: string,
  mEvent: MatrixEvent,
  editor: Editor,
  isMarkdown: boolean
): IContent | undefined => {
  const plainText = toPlainText(editor.children, isMarkdown).trim();
  const customHtml = trimCustomHtml(
    toMatrixCustomHTML(editor.children, {
      allowTextFormatting: true,
      allowBlockMarkdown: isMarkdown,
      allowInlineMarkdown: isMarkdown,
    })
  );

  const [prevBody, prevCustomHtml, prevMentions] = getPrevBodyAndFormattedBody(room, mEvent);

  if (plainText === '') return undefined;
  if (prevBody) {
    if (prevCustomHtml && trimReplyFromFormattedBody(prevCustomHtml) === customHtml) {
      return undefined;
    }
    if (
      !prevCustomHtml &&
      prevBody === plainText &&
      customHtmlEqualsPlainText(customHtml, plainText)
    ) {
      return undefined;
    }
  }

  const newContent: IContent = {
    msgtype: mEvent.getContent().msgtype,
    body: plainText,
  };

  const mentionData = getMentions(mx, roomId, editor);
  prevMentions?.user_ids?.forEach((prevMentionId) => {
    mentionData.users.add(prevMentionId);
  });

  newContent['m.mentions'] = getMentionContent(Array.from(mentionData.users), mentionData.room);

  if (!customHtmlEqualsPlainText(customHtml, plainText)) {
    newContent.format = 'org.matrix.custom.html';
    newContent.formatted_body = customHtml;
  }

  return {
    ...newContent,
    body: `* ${plainText}`,
    'm.new_content': newContent,
    'm.relates_to': {
      event_id: mEvent.getId(),
      rel_type: RelationType.Replace,
    },
  };
};
