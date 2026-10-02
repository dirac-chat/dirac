import sanitizeHtml from 'sanitize-html';
import { normalizeIndexText } from './searchText';
import { includeMentionSearchText } from './mentionSearchText';
import { hasExplicitUserMention } from '../../notifications/mentions';
import { URL_REG } from '../../utils/regex';
import { sanitizeCustomHtml } from '../../utils/sanitize';
import {
  MATRIX_BLUR_HASH_PROPERTY_NAME,
  MATRIX_SPOILER_PROPERTY_NAME,
  MATRIX_SPOILER_REASON_PROPERTY_NAME,
} from '../../../types/matrix/common';
import { StablePollStart } from '../../../types/matrix/room';
import type {
  IndexableEvent,
  MediaKind,
  MediaRecord,
  PollRecord,
  ReactionKind,
  ReactionRecord,
  UrlRecord,
} from './types';

type IndexableInput = {
  eventId: string;
  roomId: string;
  sender: string;
  originServerTs: number;
  type: string;
  content: Record<string, unknown>;
  isRedacted?: boolean;
  myUserId: string;
};

// The names Matrix gives these, stable and from before they were.
const M_POLL_START = { name: 'm.poll.start', altName: 'org.matrix.msc3381.poll.start' };
const M_TEXT = { name: 'm.text', altName: 'org.matrix.msc1767.text' };
const POLL_KINDS_UNDISCLOSED = ['m.poll.undisclosed', 'org.matrix.msc3381.poll.undisclosed'];
const MsgType = { Image: 'm.image', Video: 'm.video', Audio: 'm.audio', File: 'm.file' };

const POLL_START_TYPES = new Set([M_POLL_START.name, M_POLL_START.altName, StablePollStart]);

/**
 * An event as the homeserver or the backend hands it over: the full event,
 * decrypted. This is what the index is built from.
 */
export type SourceEvent = {
  event_id?: string;
  sender?: string;
  origin_server_ts?: number;
  type?: string;
  content?: Record<string, unknown>;
  /** The event a redaction removes, where the room version keeps it here. */
  redacts?: string;
  unsigned?: { redacted_because?: unknown; [key: string]: unknown };
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function sanitizeCloneableValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    typeof value === 'undefined'
  ) {
    return value;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    return undefined;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => {
      const sanitized = sanitizeCloneableValue(entry, seen);
      return sanitized === undefined ? null : sanitized;
    });
  }

  if (typeof value !== 'object') {
    return undefined;
  }

  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);

  const sanitizedRecord: Record<string, unknown> = {};
  Object.entries(value).forEach(([key, entryValue]) => {
    const sanitized = sanitizeCloneableValue(entryValue, seen);
    if (sanitized !== undefined) {
      sanitizedRecord[key] = sanitized;
    }
  });

  return sanitizedRecord;
}

function sanitizeContentRecord(content: Record<string, unknown>): Record<string, unknown> {
  const sanitized = sanitizeCloneableValue(content);
  if (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
    return sanitized as Record<string, unknown>;
  }
  return {};
}

function getTextFromContent(content: Record<string, unknown>): string {
  return (
    asString(content[M_TEXT.name]) ||
    asString(content[M_TEXT.altName]) ||
    asString(content.body) ||
    ''
  );
}

function normalizeSearchText(parts: Array<string | undefined>): string | undefined {
  const text = normalizeIndexText(
    parts.flatMap((part) => (typeof part === 'string' ? [part] : [])).join('\n')
  )
    .replace(/\s+/g, ' ')
    .trim();
  return text || undefined;
}

function trimReplyFromFormattedBody(formattedBody: string): string {
  const suffix = '</mx-reply>';
  const i = formattedBody.lastIndexOf(suffix);
  if (i < 0) return formattedBody;
  return formattedBody.slice(i + suffix.length);
}

function trimReplyFromBody(body: string): string {
  const match = body.match(/^> <.+?> .+\n(>.*\n)*?\n/m);
  if (!match) return body;
  return body.slice(match[0].length);
}

function decodeHtmlEntities(text: string): string {
  const namedEntities: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  };

  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
    const lowerEntity = entity.toLowerCase();
    if (lowerEntity in namedEntities) return namedEntities[lowerEntity];

    if (lowerEntity.startsWith('#x')) {
      const codePoint = Number.parseInt(lowerEntity.slice(2), 16);
      return Number.isNaN(codePoint) ? match : String.fromCodePoint(codePoint);
    }

    if (lowerEntity.startsWith('#')) {
      const codePoint = Number.parseInt(lowerEntity.slice(1), 10);
      return Number.isNaN(codePoint) ? match : String.fromCodePoint(codePoint);
    }

    return match;
  });
}

function extractVisibleTextFromFormattedBody(formattedBody: string): string | undefined {
  const sanitizedHtml = sanitizeCustomHtml(trimReplyFromFormattedBody(formattedBody));
  const htmlWithSpacing = sanitizedHtml
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(
      /<\/(blockquote|caption|details|div|h[1-6]|li|ol|p|pre|summary|table|tbody|td|th|thead|tr|ul)>/gi,
      '$&\n'
    );
  const text = sanitizeHtml(htmlWithSpacing, {
    allowedTags: [],
    allowedAttributes: {},
    disallowedTagsMode: 'discard',
  });

  return decodeHtmlEntities(text);
}

function uniqueUrls(urls: string[]): UrlRecord[] {
  const seen = new Set<string>();
  return urls.flatMap((url) => {
    if (seen.has(url)) return [];
    seen.add(url);
    try {
      const parsed = new URL(url);
      return [{ url, domain: parsed.hostname.toLowerCase() }];
    } catch {
      return [{ url }];
    }
  });
}

function extractUrls(parts: Array<string | undefined>): UrlRecord[] {
  const matches = parts.flatMap((part) => {
    if (!part) return [];
    return part.match(URL_REG) ?? [];
  });
  return uniqueUrls(matches);
}

function normalizeReactionUnicode(key: string): string {
  return key.normalize('NFC');
}

function toReactionRecord(content: Record<string, unknown>): ReactionRecord | undefined {
  const relatesTo = asRecord(content['m.relates_to']);
  if (!relatesTo || relatesTo.rel_type !== 'm.annotation') return undefined;

  const targetEventId = asString(relatesTo.event_id);
  const rawKey = asString(relatesTo.key);
  if (!targetEventId || !rawKey) return undefined;

  const reactionKind: ReactionKind = rawKey.startsWith('mxc://') ? 'custom' : 'unicode';
  const canonicalValue = reactionKind === 'custom' ? rawKey : normalizeReactionUnicode(rawKey);

  return {
    targetEventId,
    reactionKind,
    reactionCanonicalKey: `${reactionKind === 'custom' ? 'c' : 'u'}:${canonicalValue}`,
    reactionUnicode: reactionKind === 'unicode' ? canonicalValue : undefined,
    reactionMxcUrl: reactionKind === 'custom' ? rawKey : undefined,
    shortcode: asString(content.shortcode),
  };
}

function toPollRecord(effectiveContent: Record<string, unknown>): PollRecord | undefined {
  const pollData =
    asRecord(effectiveContent[M_POLL_START.name]) ||
    asRecord(effectiveContent[M_POLL_START.altName]) ||
    (POLL_START_TYPES.has(asString(effectiveContent.type) ?? '') ? effectiveContent : undefined);
  if (!pollData) return undefined;

  const questionData = asRecord(pollData.question);
  const answers = Array.isArray(pollData.answers)
    ? pollData.answers
        .map((answer) => asRecord(answer))
        .flatMap((answer) => {
          if (!answer) return [];
          const answerText = getTextFromContent(answer);
          return answerText ? [answerText] : [];
        })
    : [];

  const question = questionData ? getTextFromContent(questionData) : getTextFromContent(pollData);

  return {
    question,
    answers,
    maxSelections:
      typeof pollData.max_selections === 'number' ? pollData.max_selections : undefined,
    pollKind: asString(pollData.kind),
    isUndisclosed:
      typeof pollData.kind === 'string' && POLL_KINDS_UNDISCLOSED.includes(pollData.kind),
  };
}

function toMediaRecord(
  type: string,
  effectiveContent: Record<string, unknown>
): MediaRecord | undefined {
  const msgtype = asString(effectiveContent.msgtype);
  let mediaKind: MediaKind | undefined;
  if (type === 'm.sticker') {
    mediaKind = 'sticker';
  } else if (msgtype === MsgType.Image) {
    mediaKind = 'image';
  } else if (msgtype === MsgType.Video) {
    mediaKind = 'video';
  } else if (msgtype === MsgType.Audio) {
    mediaKind = 'audio';
  } else if (msgtype === MsgType.File) {
    mediaKind = 'file';
  }

  if (!mediaKind) return undefined;

  const info = asRecord(effectiveContent.info);
  const file = asRecord(effectiveContent.file);
  const thumbnailFile = asRecord(info?.thumbnail_file);
  const thumbnailInfo = asRecord(info?.thumbnail_info);
  const mxcUrl = asString(file?.url) || asString(effectiveContent.url);

  return {
    mediaKind,
    body: asString(effectiveContent.body),
    filename: asString(effectiveContent.filename),
    mimeType: asString(info?.mimetype),
    size: typeof info?.size === 'number' ? info.size : undefined,
    width: typeof info?.w === 'number' ? info.w : undefined,
    height: typeof info?.h === 'number' ? info.h : undefined,
    duration: typeof info?.duration === 'number' ? info.duration : undefined,
    mxcUrl,
    encryptedFile: file,
    thumbnailMxcUrl: asString(info?.thumbnail_url),
    thumbnailFile,
    thumbnailInfo,
    blurhash: asString(info?.[MATRIX_BLUR_HASH_PROPERTY_NAME]),
    spoiler: effectiveContent[MATRIX_SPOILER_PROPERTY_NAME] === true,
    spoilerReason: asString(effectiveContent[MATRIX_SPOILER_REASON_PROPERTY_NAME]),
  };
}

export function buildIndexableEvent(input: IndexableInput): IndexableEvent | null {
  const { myUserId, type } = input;
  const content = sanitizeContentRecord(input.content);
  if (input.isRedacted) return null;

  const newContent = asRecord(content['m.new_content']);
  const effectiveContent = newContent ?? content;
  const msgtype = asString(effectiveContent.msgtype);
  const body = asString(effectiveContent.body);
  const visibleBody = body ? trimReplyFromBody(body) : undefined;
  const formattedBody = asString(effectiveContent.formatted_body);

  if (type === 'm.reaction') {
    const reaction = toReactionRecord(content);
    if (!reaction) return null;
    return {
      eventId: input.eventId,
      roomId: input.roomId,
      sender: input.sender,
      originServerTs: input.originServerTs,
      type,
      contentKind: 'reaction',
      effectiveContent: content,
      mentionsRoom: false,
      mentionsUser: false,
      mentions: [],
      hasUrl: false,
      hasMedia: false,
      hasAttachment: false,
      hasPoll: false,
      hasSticker: false,
      urls: [],
      reaction,
    };
  }

  if (type !== 'm.room.message' && type !== 'm.sticker' && !POLL_START_TYPES.has(type)) {
    return null;
  }

  const mentions = asRecord(effectiveContent['m.mentions']);
  const mentionsRoom = mentions?.room === true;
  const mentionUserIds = Array.isArray(mentions?.user_ids)
    ? mentions.user_ids.filter((userId): userId is string => typeof userId === 'string')
    : [];
  const mentionsUser =
    hasExplicitUserMention(effectiveContent, myUserId) ||
    mentionUserIds.includes(myUserId) ||
    (typeof body === 'string' && body.includes(myUserId)) ||
    (typeof formattedBody === 'string' && formattedBody.includes(myUserId));

  const relation = asRecord(content['m.relates_to']);
  const relationType = asString(relation?.rel_type);
  const threadRootId = relationType === 'm.thread' ? asString(relation?.event_id) : undefined;
  const replyToEventId = asString(asRecord(relation?.['m.in_reply_to'])?.event_id);

  const media = toMediaRecord(type, effectiveContent);
  const poll = POLL_START_TYPES.has(type) ? toPollRecord(effectiveContent) : undefined;

  // Only derive has:url from user-visible plaintext fields. `formatted_body`
  // can contain Matrix-generated links for mentions/replies that do not
  // represent an actual URL in the message body.
  const urls = extractUrls([
    body,
    asString(effectiveContent.filename),
    poll?.question,
    ...(poll?.answers ?? []),
  ]);
  const visibleBodyForSearch = visibleBody;

  const visibleFormattedBody = formattedBody
    ? extractVisibleTextFromFormattedBody(formattedBody)
    : undefined;
  const searchText = poll
    ? normalizeSearchText([
        poll.question,
        ...poll.answers,
        visibleBodyForSearch,
        visibleFormattedBody,
      ])
    : normalizeSearchText([
        visibleBodyForSearch,
        visibleFormattedBody,
        asString(effectiveContent.filename),
      ]);
  let contentKind: IndexableEvent['contentKind'] = 'message';
  if (poll) {
    contentKind = 'poll';
  } else if (type === 'm.sticker') {
    contentKind = 'sticker';
  }

  return {
    eventId: input.eventId,
    roomId: input.roomId,
    sender: input.sender,
    originServerTs: input.originServerTs,
    type,
    contentKind,
    msgtype,
    body,
    formattedBody,
    searchText: includeMentionSearchText(searchText ?? '', effectiveContent),
    effectiveContent,
    mentionsRoom,
    mentionsUser,
    mentions: mentionUserIds.map((userId) => ({ userId })),
    threadRootId,
    replyToEventId,
    relationType,
    hasUrl: urls.length > 0,
    hasMedia: !!media,
    hasAttachment: !!media,
    hasPoll: !!poll,
    hasSticker: type === 'm.sticker',
    urls,
    media,
    poll,
  };
}

export function extractIndexableEvent(
  event: SourceEvent,
  roomId: string,
  myUserId: string
): IndexableEvent | null {
  const { event_id: eventId, sender, type } = event;
  if (!eventId || !sender || !type) return null;

  return buildIndexableEvent({
    eventId,
    roomId,
    sender,
    originServerTs: typeof event.origin_server_ts === 'number' ? event.origin_server_ts : 0,
    type,
    content: asRecord(event.content) ?? {},
    isRedacted: !!event.unsigned?.redacted_because,
    myUserId,
  });
}

/** The event a redaction removes: room versions keep it in different places. */
export function getRedactedEventId(event: SourceEvent): string | undefined {
  if (event.type !== 'm.room.redaction') return undefined;
  return asString(event.redacts) ?? asString(asRecord(event.content)?.redacts);
}

export function reindexStoredEventContent(
  storedEvent: Pick<
    IndexableEvent,
    | 'eventId'
    | 'roomId'
    | 'sender'
    | 'originServerTs'
    | 'type'
    | 'effectiveContent'
    | 'mentionsUser'
    | 'mentionsRoom'
    | 'mentions'
    | 'threadRootId'
    | 'replyToEventId'
    | 'relationType'
    | 'msgtype'
    | 'contentKind'
    | 'hasUrl'
    | 'hasMedia'
    | 'hasAttachment'
    | 'hasPoll'
    | 'hasSticker'
    | 'urls'
  >,
  updatedContent: Record<string, unknown>,
  myUserId: string
): IndexableEvent | null {
  const nextEffectiveContent = {
    ...(storedEvent.msgtype && updatedContent.msgtype === undefined
      ? { msgtype: storedEvent.msgtype }
      : {}),
    ...updatedContent,
  };

  return buildIndexableEvent({
    eventId: storedEvent.eventId,
    roomId: storedEvent.roomId,
    sender: storedEvent.sender,
    originServerTs: storedEvent.originServerTs,
    type: storedEvent.type,
    content: {
      ...nextEffectiveContent,
      ...(storedEvent.replyToEventId || storedEvent.threadRootId || storedEvent.relationType
        ? {
            'm.relates_to': {
              ...(storedEvent.relationType && storedEvent.threadRootId
                ? {
                    rel_type: storedEvent.relationType,
                    event_id: storedEvent.threadRootId,
                  }
                : {}),
              ...(storedEvent.replyToEventId
                ? {
                    'm.in_reply_to': {
                      event_id: storedEvent.replyToEventId,
                    },
                  }
                : {}),
            },
          }
        : {}),
    },
    myUserId,
  });
}

export function getEditedEventId(event: SourceEvent): string | undefined {
  const relation = asRecord(asRecord(event.content)?.['m.relates_to']);
  if (relation?.rel_type === 'm.replace') {
    return asString(relation.event_id);
  }
  return undefined;
}

export function getEditContent(event: SourceEvent): Record<string, unknown> | null {
  const content = asRecord(asRecord(event.content)?.['m.new_content']);
  return content ? sanitizeContentRecord(content) : null;
}
