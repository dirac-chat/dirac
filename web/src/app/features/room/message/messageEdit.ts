import { Descendant, Editor } from 'slate';
import {
  IContent,
  IMentions,
  MatrixClient,
  MatrixEvent,
  MsgType,
  RelationType,
  Room,
} from 'matrix-js-sdk';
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

const MEDIA_MSGTYPES: ReadonlySet<string> = new Set([
  MsgType.Image,
  MsgType.Video,
  MsgType.Audio,
  MsgType.File,
]);

const isMediaMsgType = (msgtype: unknown): boolean =>
  typeof msgtype === 'string' && MEDIA_MSGTYPES.has(msgtype);

/**
 * The editable text of a message. For text messages that's the body. For media
 * messages (MSC2530) it's the caption, which only exists when `filename` is
 * present and differs from `body`; a bare attachment has no caption, so editing
 * starts from an empty editor (letting the user add one).
 */
const getEditableText = (content: IContent): [string | undefined, string | undefined] => {
  const { body, formatted_body: customHtml, filename }: Record<string, unknown> = content;
  if (isMediaMsgType(content.msgtype)) {
    const hasCaption = typeof filename === 'string' && filename !== body;
    if (!hasCaption) return [undefined, undefined];
  }
  return [
    typeof body === 'string' ? body : undefined,
    typeof customHtml === 'string' ? customHtml : undefined,
  ];
};

/**
 * The most recent content for an editable message, following any prior edit
 * (`m.new_content`).
 */
const getLatestContent = (room: Room, mEvent: MatrixEvent): IContent => {
  const evtId = mEvent.getId()!;
  const evtTimeline = room.getTimelineForEvent(evtId);
  const editedEvent = evtTimeline && getEditedEvent(evtId, mEvent, evtTimeline.getTimelineSet());
  return editedEvent?.getContent()['m.new_content'] ?? mEvent.getContent();
};

/**
 * Resolve the most recent editable text / formatted text / mentions for an
 * editable message, following any prior edit (`m.new_content`).
 */
const getPrevBodyAndFormattedBody = (
  room: Room,
  mEvent: MatrixEvent
): [string | undefined, string | undefined, IMentions | undefined] => {
  const content = getLatestContent(room, mEvent);
  const [body, customHtml] = getEditableText(content);
  const mMentions: IMentions | undefined = content['m.mentions'];

  return [body, customHtml, mMentions];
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

  const latestContent = getLatestContent(room, mEvent);
  const isMedia = isMediaMsgType(latestContent.msgtype);

  const [prevBody, prevCustomHtml, prevMentions] = getPrevBodyAndFormattedBody(room, mEvent);

  // A text message can't be emptied; a media caption can (revert to bare media).
  if (plainText === '' && !isMedia) return undefined;
  if (prevBody !== undefined) {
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
  } else if (plainText === '') {
    // Bare media with an empty editor — nothing to change.
    return undefined;
  }

  const mentionData = getMentions(mx, roomId, editor);
  prevMentions?.user_ids?.forEach((prevMentionId) => {
    mentionData.users.add(prevMentionId);
  });
  const mMentions = getMentionContent(Array.from(mentionData.users), mentionData.room);

  let newContent: IContent;
  if (isMedia) {
    // Preserve the attachment (url/file/info/filename/spoiler…) and replace only
    // the caption — the edit must not drop the media or it would corrupt the event.
    const base: IContent = { ...latestContent };
    delete base['m.relates_to'];
    delete (base as Record<string, unknown>)['m.new_content'];
    delete base.format;
    delete base.formatted_body;
    delete base['m.mentions'];
    newContent = base;
    if (plainText === '') {
      // Cleared caption: body falls back to the filename so it renders bare again.
      newContent.body =
        typeof latestContent.filename === 'string'
          ? latestContent.filename
          : (latestContent.body as string);
    } else {
      newContent.body = plainText;
      if (!customHtmlEqualsPlainText(customHtml, plainText)) {
        newContent.format = 'org.matrix.custom.html';
        newContent.formatted_body = customHtml;
      }
    }
    newContent['m.mentions'] = mMentions;
  } else {
    newContent = {
      msgtype: latestContent.msgtype,
      body: plainText,
    };
    newContent['m.mentions'] = mMentions;
    if (!customHtmlEqualsPlainText(customHtml, plainText)) {
      newContent.format = 'org.matrix.custom.html';
      newContent.formatted_body = customHtml;
    }
  }

  return {
    ...newContent,
    body: `* ${newContent.body}`,
    'm.new_content': newContent,
    'm.relates_to': {
      event_id: mEvent.getId(),
      rel_type: RelationType.Replace,
    },
  };
};
