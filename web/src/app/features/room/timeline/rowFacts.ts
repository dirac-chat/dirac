import type { EventBody, EventItem, JsonValue } from '../../../../backend/protocol.gen';
import { plainBodyOf } from '../../../utils/room';
import { sentContent } from '../timelineRows';
import type { TimelineRowProps } from './rowContext';

type Content = Record<string, unknown>;

/** The fields of a content, which anybody can have written: none where it is no object. */
export const fieldsOf = (content: JsonValue | undefined): Content =>
  content && typeof content === 'object' && !Array.isArray(content) ? (content as Content) : {};

const textOf = (content: JsonValue | undefined, field: string): string | undefined => {
  const text = fieldsOf(content)[field];
  return typeof text === 'string' ? text : undefined;
};

/** The kind of a message (`m.text`), or an empty text where it names none. */
export const msgTypeOf = (content: JsonValue): string => textOf(content, 'msgtype') ?? '';

/**
 * What an edited message said before, the oldest first: each text once, and
 * not the one it has now. That one is told as it was sent, the earlier ones
 * from each other as they show: with their spoilers named.
 */
export const earlierTexts = ({ body, previousContents }: EventItem): string[] => {
  if (body.t !== 'message' || body.eventType !== 'm.room.message') return [];
  const now = textOf(body.content, 'body');
  if (now === undefined) return [];
  const shown = previousContents.flatMap((content) => {
    const text = textOf(content, 'body');
    return text === undefined || text === now ? [] : [plainBodyOf(fieldsOf(content)) ?? text];
  });
  return Array.from(new Set(shown));
};

/** What this device is to keep of a message, to show it after it is deleted: its spoilers are named. */
export const textToKeep = (item: EventItem): { body: string; msgtype?: string } | undefined => {
  const content = item.eventId ? sentContent(item) : undefined;
  return content === undefined
    ? undefined
    : { body: plainBodyOf(fieldsOf(content)) ?? '', msgtype: textOf(content, 'msgtype') };
};

/** The type of an event, also of those that the backend names by what they tell. */
export const eventTypeOf = (body: EventBody): string => {
  if ('eventType' in body) return body.eventType;
  switch (body.t) {
    case 'membership':
    case 'profile':
      return 'm.room.member';
    case 'callInvite':
      return 'm.call.invite';
    case 'rtcNotification':
      return 'm.rtc.notification';
    default:
      return body.t;
  }
};

export const stateKeyOf = (body: EventBody): string | undefined => {
  if (body.t === 'state') return body.stateKey;
  return body.t === 'membership' || body.t === 'profile' ? body.userId : undefined;
};

const sameMembers = (one: EventItem[] | undefined, other: EventItem[] | undefined): boolean =>
  one === other ||
  (!!one &&
    !!other &&
    one.length === other.length &&
    one.every((item, index) => item === other[index]));

/**
 * Whether a row would look the same with other props. The list of a group is
 * made anew each time the rows are: only its members count.
 */
export const isSameRow = (before: TimelineRowProps, now: TimelineRowProps): boolean =>
  before.item === now.item &&
  before.poll === now.poll &&
  before.highlightId === now.highlightId &&
  before.collapse === now.collapse &&
  before.highlight === now.highlight &&
  before.edit === now.edit &&
  before.hiddenContentVisible === now.hiddenContentVisible &&
  before.ctx === now.ctx &&
  sameMembers(before.images, now.images);
