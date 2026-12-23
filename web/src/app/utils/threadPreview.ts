import { EventSummary, RoomThread } from '../../backend/protocol.gen';
import { plainBodyOf, trimReplyFromBody } from './room';

const trimSnippet = (value: string, max = 80): string => {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1)}…`;
};

const POLL_START_TYPES = ['m.poll.start', 'org.matrix.msc3381.poll.start'];

const contentSnippet = (
  eventType: string,
  content: Record<string, unknown>,
  max: number
): string | undefined => {
  if (eventType === 'm.room.message') {
    const plain = plainBodyOf(content);
    const body = plain === undefined ? undefined : trimReplyFromBody(plain);
    const filename = typeof content.filename === 'string' ? content.filename : undefined;
    const msgType = content.msgtype;
    const textBody = typeof body === 'string' && body.trim().length > 0 ? body : undefined;
    const fileLabel = filename?.trim().length ? filename : textBody;

    if (msgType === 'm.text' || msgType === 'm.emote' || msgType === 'm.notice') {
      if (textBody) return trimSnippet(textBody, max);
      return undefined;
    }

    if (msgType === 'm.image') return fileLabel ? trimSnippet(fileLabel, max) : 'Image';
    if (msgType === 'm.video') return fileLabel ? trimSnippet(fileLabel, max) : 'Video';
    if (msgType === 'm.audio') return fileLabel ? trimSnippet(fileLabel, max) : 'Audio';
    if (msgType === 'm.file') return fileLabel ? trimSnippet(fileLabel, max) : 'File';
    if (textBody) return trimSnippet(textBody, max);
    return undefined;
  }

  if (eventType === 'm.sticker') return 'Sticker';
  if (POLL_START_TYPES.includes(eventType)) {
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

/** A line of text for an event in the thread list; none for what cannot be read. */
const getEventTextSnippet = (event?: EventSummary, max = 80): string | undefined => {
  if (!event) return undefined;
  const { body } = event;
  switch (body.t) {
    case 'message':
    case 'other':
      return contentSnippet(body.eventType, (body.content ?? {}) as Record<string, unknown>, max);
    case 'sticker':
      return 'Sticker';
    case 'poll':
      return body.poll.question ? trimSnippet(`Poll: ${body.poll.question}`, max) : 'Poll';
    default:
      return undefined;
  }
};

export const getThreadTitle = (thread: RoomThread): string => {
  const rootSnippet = getEventTextSnippet(thread.root);
  if (rootSnippet) return rootSnippet;

  const latestSnippet = getEventTextSnippet(thread.latest);
  if (latestSnippet) return latestSnippet;

  return 'Encrypted thread';
};

export const getThreadPreview = (thread: RoomThread, max = 80): string => {
  const latestSnippet = getEventTextSnippet(thread.latest, max);
  return latestSnippet ?? 'Encrypted message';
};
