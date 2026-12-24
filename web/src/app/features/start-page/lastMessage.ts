import type { RoomSummary } from '../../../backend/protocol.gen';
import { hiddenText, hidesSomething } from './hiddenText';
import { nameInWords } from '../../utils/nameInWords';

type Content = Record<string, unknown>;

/** A line is cut off by its width; more than this never fits one. */
const MOST = 300;

const record = (value: unknown): Content =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Content) : {};
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;

/** The words of a reply without those of what it answers, which older clients put in front. */
const withoutQuote = (body: string): string => {
  const lines = body.split('\n');
  const first = lines.findIndex((line) => !line.startsWith('>'));
  if (first <= 0) return body;
  return lines.slice(lines[first] === '' ? first + 1 : first).join('\n');
};

const words = (content: Content): string | undefined => {
  const html = content.format === 'org.matrix.custom.html' && text(content.formatted_body);
  // The plain body spells out what is hidden.
  if (html && hidesSomething(html)) return text(hiddenText(html));
  const body = text(content.body);
  return body && text(withoutQuote(body));
};

const POLLS = ['m.poll.start', 'org.matrix.msc3381.poll.start'];

const question = (content: Content): string | undefined => {
  const start = record(
    content['m.poll.start'] ?? content['org.matrix.msc3381.poll.start'] ?? content['m.poll']
  );
  const asked = record(start.question);
  const parts = asked['m.text'];
  return (
    text(parts) ??
    (Array.isArray(parts)
      ? parts.map((part) => text(record(part).body)).find(Boolean)
      : undefined) ??
    text(asked['org.matrix.msc1767.text']) ??
    text(asked.body)
  );
};

/** What kind of message it is, or what it says, in the words of a notification. */
const said = (eventType: string, event: Content): string | undefined => {
  const edited = event['m.new_content'];
  const content = edited ? record(edited) : event;
  if (eventType === 'm.sticker') return 'Sent a sticker';
  if (POLLS.includes(eventType)) {
    const asked = question(content);
    return asked ? `Poll: ${asked}` : 'Started a poll';
  }
  if (eventType !== 'm.room.message') return undefined;
  switch (content.msgtype) {
    case 'm.image':
      return 'Sent an image';
    case 'm.video':
      return 'Sent a video';
    case 'm.audio':
      return content['org.matrix.msc3245.voice'] ? 'Sent a voice message' : 'Sent an audio file';
    case 'm.file':
      return 'Sent a file';
    case 'm.location':
      return 'Shared a location';
    case 'm.emote': {
      const does = words(content);
      return does ? `* ${does}` : 'New message';
    }
    default:
      return words(content) ?? 'New message';
  }
};

const oneLine = (line: string): string => {
  const flat = line.replace(/\s+/g, ' ').trim();
  const letters = [...flat.slice(0, MOST * 2)];
  return letters.length > MOST ? `${letters.slice(0, MOST).join('')}…` : flat;
};

/**
 * The last message of a room in one line, with who wrote it. Nothing where
 * the last event is no message, is gone, cannot be read, or is from someone
 * in `blocked`.
 */
export const lastMessage = (
  room: Pick<RoomSummary, 'latest' | 'isDirect' | 'directTargets'>,
  own: string,
  blocked: readonly string[],
  nameOf: (userId: string) => string
): string | undefined => {
  const { latest } = room;
  if (!latest || blocked.includes(latest.sender)) return undefined;
  const { body } = latest;
  if (body.t !== 'message' && body.t !== 'sticker' && body.t !== 'poll' && body.t !== 'other') {
    return undefined;
  }
  let line = said(body.eventType, record(body.content));
  if (line === undefined) return undefined;
  // What the timeline warns about says nothing of itself here.
  if (latest.shield && latest.shield !== 'none') line = 'New message';
  line = oneLine(line);
  if (latest.failed) return `Not sent: ${line}`;
  if (latest.sender === own) return `You: ${line}`;
  // In a chat with one person it is clear who wrote.
  if (room.isDirect && room.directTargets.length <= 1) return line;
  return `${nameInWords(latest.senderProfile?.displayName || nameOf(latest.sender))}: ${line}`;
};
