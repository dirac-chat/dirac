import { MatrixEvent, MsgType, Thread } from 'matrix-js-sdk';
import { trimReplyFromBody } from './room';

const trimSnippet = (value: string, max = 80): string => {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1)}…`;
};

const getEventTextSnippet = (mEvent?: MatrixEvent): string | undefined => {
  if (!mEvent || mEvent.isRedacted()) return undefined;

  const eType = mEvent.getType();
  const content = mEvent.getContent<Record<string, unknown>>();

  if (eType === 'm.room.message') {
    const body = typeof content.body === 'string' ? trimReplyFromBody(content.body) : undefined;
    const msgType = content.msgtype;

    if (typeof body === 'string' && body.trim().length > 0) {
      if (msgType === MsgType.Text || msgType === MsgType.Emote || msgType === MsgType.Notice) {
        return trimSnippet(body);
      }
    }

    if (msgType === MsgType.Image) return 'Image';
    if (msgType === MsgType.Video) return 'Video';
    if (msgType === MsgType.Audio) return 'Audio';
    if (msgType === MsgType.File) return 'File';
    if (typeof body === 'string' && body.trim().length > 0) return trimSnippet(body);
    return undefined;
  }

  if (eType === 'm.room.encrypted') return undefined;
  if (eType === 'm.sticker') return 'Sticker';
  if (eType === 'm.poll.start' || eType === 'org.matrix.msc3381.poll.start') return 'Poll';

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

export const getThreadPreview = (thread: Thread): string => {
  const latestSnippet = getEventTextSnippet(getThreadLatestEvent(thread));
  return latestSnippet ?? 'Encrypted message';
};

export const getThreadLatestTs = (thread: Thread): number => {
  const latestEvent = getThreadLatestEvent(thread);
  return latestEvent?.getTs() ?? thread.rootEvent?.getTs() ?? 0;
};
