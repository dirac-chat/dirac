import { MatrixEvent, MsgType, Thread } from 'matrix-js-sdk';
import { trimReplyFromBody } from './room';

const trimSnippet = (value: string, max = 80): string => {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1)}…`;
};

const getEventTextSnippet = (mEvent?: MatrixEvent, max = 80): string | undefined => {
  if (!mEvent || mEvent.isRedacted()) return undefined;

  const eType = mEvent.getType();
  const content = mEvent.getContent<Record<string, unknown>>();

  if (eType === 'm.room.message') {
    const body = typeof content.body === 'string' ? trimReplyFromBody(content.body) : undefined;
    const filename = typeof content.filename === 'string' ? content.filename : undefined;
    const msgType = content.msgtype;
    const textBody = typeof body === 'string' && body.trim().length > 0 ? body : undefined;
    const fileLabel = filename?.trim().length ? filename : textBody;

    if (msgType === MsgType.Text || msgType === MsgType.Emote || msgType === MsgType.Notice) {
      if (textBody) return trimSnippet(textBody, max);
      return undefined;
    }

    if (msgType === MsgType.Image) return fileLabel ? trimSnippet(fileLabel, max) : 'Image';
    if (msgType === MsgType.Video) return fileLabel ? trimSnippet(fileLabel, max) : 'Video';
    if (msgType === MsgType.Audio) return fileLabel ? trimSnippet(fileLabel, max) : 'Audio';
    if (msgType === MsgType.File) return fileLabel ? trimSnippet(fileLabel, max) : 'File';
    if (textBody) return trimSnippet(textBody, max);
    return undefined;
  }

  if (eType === 'm.room.encrypted') return undefined;
  if (eType === 'm.sticker') return 'Sticker';
  if (eType === 'm.poll.start' || eType === 'org.matrix.msc3381.poll.start') {
    const pollData = (content['m.poll.start'] ?? content['org.matrix.msc3381.poll.start']) as
      | Record<string, unknown>
      | undefined;
    const q = pollData?.question as Record<string, unknown> | undefined;
    const qText = q
      ? ((q['org.matrix.msc1767.text'] ?? q['m.text'] ?? q.body) as string | undefined)
      : undefined;
    return qText ? trimSnippet(`Poll: ${qText}`, max) : 'Poll';
  }

  return undefined;
};

const getThreadLatestEvent = (thread: Thread): MatrixEvent | undefined =>
  thread.lastReply() ?? thread.replyToEvent ?? thread.rootEvent ?? undefined;

export const getThreadTitle = (thread: Thread): string => {
  const { rootEvent } = thread;
  const rootSnippet = getEventTextSnippet(rootEvent);
  if (rootSnippet) return rootSnippet;

  const latestSnippet = getEventTextSnippet(getThreadLatestEvent(thread));
  if (latestSnippet) return latestSnippet;

  return 'Encrypted thread';
};

export const getThreadPreview = (thread: Thread, max = 80): string => {
  const latestSnippet = getEventTextSnippet(getThreadLatestEvent(thread), max);
  return latestSnippet ?? 'Encrypted message';
};

export const getThreadLatestTs = (thread: Thread): number => {
  const latestEvent = getThreadLatestEvent(thread);
  return latestEvent?.getTs() ?? thread.rootEvent?.getTs() ?? 0;
};
