// The filters of a message search as its address keeps them, and how a
// result of the homeserver's search is held to them on this device: the
// homeserver takes the words, the rooms and the senders; everything else
// the index knows of a message (mentions, attachments, links, reactions,
// dates) is read here from the message itself, as the index reads it.
import type { ReactionGroup } from '../../../backend/protocol.gen';
import { decodeSearchParamValueArray, encodeSearchParamValueArray } from '../../pages/pathUtils';
import { withoutEnd } from '../../utils/common';
import {
  TimeZone,
  formatDateTimeLocal as zonedDateTimeLocal,
  parseDateTimeLocal,
} from '../../utils/time';
import type {
  SearchEvent,
  ReactionKind,
  ReactionSearchFilter,
  ReactionSearchPredicate,
} from './searchIndex';
import { reactionPredicates } from './searchIndex';

/** The address parameters that filter a search (its scope and order apart). */
export const FILTER_PARAMS = [
  'senders',
  'mentions',
  'domains',
  'reactions',
  'mentionedUser',
  'mentionedRoom',
  'has',
  'afterTs',
  'beforeTs',
] as const;

/** What a message can have, by the words of the filter itself. */
export const HAS_OPTIONS = [
  { key: 'image', label: 'Picture' },
  { key: 'video', label: 'Video' },
  { key: 'audio', label: 'Audio' },
  { key: 'file', label: 'File' },
  { key: 'url', label: 'Link' },
  { key: 'poll', label: 'Poll' },
  { key: 'sticker', label: 'Sticker' },
  { key: 'location', label: 'Location' },
] as const;

/** What a search keeps of its filters, read from its address. */
export type SearchFilterValues = {
  senders?: string[];
  mentionedUserIds?: string[];
  domains?: string[];
  reactions?: ReactionSearchFilter;
  mentionedUser?: boolean;
  mentionedRoom?: boolean;
  hasTypes?: string[];
  afterTs?: number;
  beforeTs?: number;
};

const list = (value: string | null): string[] | undefined => {
  const items = value ? decodeSearchParamValueArray(value).filter((item) => item.length > 0) : [];
  return items.length > 0 ? items : undefined;
};

const timeOf = (value: string | null): number | undefined => {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

export const parseTimestampSearchParam = (value?: string): number | undefined => {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return undefined;
  return parsed;
};

/** A filter's date as the date pickers show it, the wall clock of the zone. */
export const formatDateTimeLocal = (timestamp: number | undefined, zone: TimeZone): string =>
  zonedDateTimeLocal(timestamp, zone);

const isReactionKind = (value: unknown): value is ReactionKind =>
  value === 'unicode' || value === 'custom';

const parseReactionSelection = (
  value: unknown
): {
  canonicalKey: string;
  reactionKind?: ReactionKind;
  reactionUnicode?: string;
  reactionMxcUrl?: string;
  shortcode?: string;
} | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const record = value as Record<string, unknown>;
  const canonicalKey = typeof record.canonicalKey === 'string' ? record.canonicalKey : undefined;
  if (!canonicalKey) return null;

  return {
    canonicalKey,
    reactionKind: isReactionKind(record.reactionKind) ? record.reactionKind : undefined,
    reactionUnicode:
      typeof record.reactionUnicode === 'string' ? record.reactionUnicode : undefined,
    reactionMxcUrl: typeof record.reactionMxcUrl === 'string' ? record.reactionMxcUrl : undefined,
    shortcode: typeof record.shortcode === 'string' ? record.shortcode : undefined,
  };
};

const parseReactionPredicate = (value: unknown): ReactionSearchPredicate | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const record = value as Record<string, unknown>;
  const sender = typeof record.sender === 'string' ? record.sender : undefined;
  const reactions = Array.isArray(record.reactions)
    ? record.reactions
        .map((item) => parseReactionSelection(item))
        .filter(
          (
            item
          ): item is {
            canonicalKey: string;
            reactionKind?: ReactionKind;
            reactionUnicode?: string;
            reactionMxcUrl?: string;
            shortcode?: string;
          } => !!item
        )
    : [];

  // Backward compatibility with the previous single-reaction predicate shape.
  const legacySelection = parseReactionSelection(record);
  if (reactions.length === 0 && legacySelection) {
    reactions.push(legacySelection);
  }

  if (reactions.length === 0 && !sender) return null;

  return {
    sender,
    reactions: reactions.length > 0 ? reactions : undefined,
  };
};

export const parseReactionSearchParam = (value?: string): ReactionSearchFilter | undefined => {
  if (!value) return undefined;

  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return undefined;

    const predicates = parsed
      .map((item) => parseReactionPredicate(item))
      .filter((item): item is ReactionSearchPredicate => !!item);

    if (predicates.length === 0) return undefined;
    return { predicates };
  } catch {
    return undefined;
  }
};

export const stringifyReactionSearchParam = (
  reactions?: ReactionSearchFilter
): string | undefined => {
  if (!reactions || reactions.predicates.length === 0) return undefined;
  return JSON.stringify(reactions.predicates);
};

/** The filters an address holds. */
export const readFilters = (params: URLSearchParams): SearchFilterValues => ({
  senders: list(params.get('senders')),
  mentionedUserIds: list(params.get('mentions')),
  domains: list(params.get('domains'))?.map((domain) => domain.toLowerCase()),
  reactions: parseReactionSearchParam(params.get('reactions') ?? undefined),
  mentionedUser: params.get('mentionedUser') === 'true' || undefined,
  mentionedRoom: params.get('mentionedRoom') === 'true' || undefined,
  hasTypes: list(params.get('has')),
  afterTs: timeOf(params.get('afterTs')),
  beforeTs: timeOf(params.get('beforeTs')),
});

/** Whether any filter is set. */
export const anyFilter = (filters: SearchFilterValues): boolean =>
  !!filters.senders ||
  !!filters.mentionedUserIds ||
  !!filters.domains ||
  !!filters.reactions ||
  !!filters.mentionedUser ||
  !!filters.mentionedRoom ||
  !!filters.hasTypes ||
  filters.afterTs !== undefined ||
  filters.beforeTs !== undefined;

/** How many filters are set, each person, kind, site and date counting once. */
export const filterCount = (filters: SearchFilterValues): number =>
  (filters.senders?.length ?? 0) +
  (filters.mentionedUserIds?.length ?? 0) +
  (filters.domains?.length ?? 0) +
  (filters.reactions?.predicates.length ?? 0) +
  (filters.mentionedUser ? 1 : 0) +
  (filters.mentionedRoom ? 1 : 0) +
  (filters.hasTypes?.length ?? 0) +
  (filters.afterTs !== undefined ? 1 : 0) +
  (filters.beforeTs !== undefined ? 1 : 0);

/** Whether a filter only the device can apply to the homeserver's results is set. */
export const deviceFilterSet = (filters: SearchFilterValues): boolean =>
  !!filters.mentionedUserIds ||
  !!filters.domains ||
  !!filters.reactions ||
  !!filters.mentionedUser ||
  !!filters.mentionedRoom ||
  !!filters.hasTypes ||
  filters.afterTs !== undefined ||
  filters.beforeTs !== undefined;

/** The kinds of message the homeserver's search never finds: it searches messages' text alone. */
export const HOMESERVER_UNSEARCHED_KINDS = ['sticker', 'poll'];
/** Said where filters are set without words over rooms the homeserver searches. */
export const HOMESERVER_NEEDS_WORDS =
  'Rooms that are not encrypted are searched by words: add words to search them too.';
/** Said where stickers or polls are asked for over rooms the homeserver searches. */
export const HOMESERVER_NO_STICKERS =
  'Stickers and polls are found in encrypted rooms only: the homeserver searches text.';
/** Said where the oldest come first over rooms the homeserver searches. */
export const HOMESERVER_NO_OLDEST =
  'Oldest first lists encrypted rooms only: the homeserver lists newest first or by relevance.';

const POLL_TYPES = ['m.poll.start', 'org.matrix.msc3381.poll.start'];
const MSGTYPE_OF: Record<string, string> = {
  image: 'm.image',
  video: 'm.video',
  audio: 'm.audio',
  file: 'm.file',
  location: 'm.location',
};

/** A plain body without the quote of the message it replies to. */
const withoutReplyQuote = (body: string): string => {
  const lines = body.split('\n');
  let start = 0;
  while (start < lines.length && lines[start].startsWith('>')) start += 1;
  if (start > 0 && start < lines.length && lines[start] === '') start += 1;
  return start > 0 ? lines.slice(start).join('\n') : body;
};

/**
 * The hosts of the web addresses in a text, as the index finds them: each
 * `http://` or `https://` up to white space, without the punctuation an
 * address does not end in where it is written.
 */
export const linkHosts = (text: string): string[] => {
  const hosts: string[] = [];
  const found = text.matchAll(/(?:^|[^\p{L}\p{N}])(https?:\/\/[^\s<>"`]+)/gu);
  [...found].forEach((match) => {
    const candidate = withoutEnd(match[1], ".,;:!?')]}*_~");
    try {
      const url = new URL(candidate);
      if (url.hostname) hosts.push(url.hostname.toLowerCase());
    } catch {
      // Not an address after all.
    }
  });
  return hosts;
};

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/**
 * Whether a message the homeserver found holds to the filters, read from
 * what it says now (`event`, its latest edit's content already in place)
 * and, for reactions, those the homeserver has of it (`reactions`; none
 * known: it does not hold to a reaction filter).
 */
export const holdsTo = (
  event: SearchEvent,
  reactions: ReactionGroup[] | undefined,
  filters: SearchFilterValues,
  me: string
): boolean => {
  const { content } = event;
  if (filters.senders && !filters.senders.includes(event.sender)) return false;
  if (filters.afterTs !== undefined && event.origin_server_ts < filters.afterTs) return false;
  if (filters.beforeTs !== undefined && event.origin_server_ts > filters.beforeTs) return false;
  const mentions = content?.['m.mentions'];
  const mentioned = strings(mentions?.user_ids);
  const body = typeof content?.body === 'string' ? content.body : '';
  const formatted = typeof content?.formatted_body === 'string' ? content.formatted_body : '';
  if (
    filters.mentionedUserIds &&
    !filters.mentionedUserIds.some((userId) => mentioned.includes(userId))
  ) {
    return false;
  }
  if (
    filters.mentionedUser &&
    !(mentioned.includes(me) || body.includes(me) || formatted.includes(me))
  ) {
    return false;
  }
  if (filters.mentionedRoom && mentions?.room !== true) return false;
  const plain = withoutReplyQuote(body);
  const filename = typeof content?.filename === 'string' ? content.filename : '';
  const hosts = [...linkHosts(plain), ...linkHosts(filename)];
  if (filters.domains && !filters.domains.some((domain) => hosts.includes(domain))) return false;
  if (filters.hasTypes) {
    const kinds = filters.hasTypes;
    const has = kinds.some((kind) => {
      if (kind === 'url') return hosts.length > 0;
      if (kind === 'sticker') return event.type === 'm.sticker';
      if (kind === 'poll') return POLL_TYPES.includes(event.type);
      const msgtype = MSGTYPE_OF[kind];
      return !!msgtype && event.type === 'm.room.message' && content?.msgtype === msgtype;
    });
    if (!has) return false;
  }
  if (filters.reactions) {
    const predicates = reactionPredicates(filters.reactions);
    const given = reactions ?? [];
    const holds = predicates.some((predicate) =>
      given.some(
        (group) =>
          (!predicate.keys || predicate.keys.includes(group.key)) &&
          (!predicate.sender || group.senders.some(({ userId }) => userId === predicate.sender))
      )
    );
    if (predicates.length > 0 && !holds) return false;
  }
  return true;
};

/** The address with one parameter set (or taken away, without a value). */
export const withParam = (
  params: URLSearchParams,
  key: string,
  value?: string
): URLSearchParams => {
  const next = new URLSearchParams(params);
  next.delete(key);
  if (value) next.set(key, value);
  return next;
};

/** A list as the address keeps it, or nothing for an empty one. */
export const listParam = (items?: string[]): string | undefined =>
  items && items.length > 0 ? encodeSearchParamValueArray(items) : undefined;

/**
 * A date and time the date pickers give, as the address keeps it: the moment
 * that wall clock means in the zone.
 */
export const timeParam = (value: string | undefined, zone: TimeZone): string | undefined => {
  if (!value) return undefined;
  const parsed = parseDateTimeLocal(value, zone);
  return parsed === undefined ? undefined : String(parsed);
};

/**
 * What each filter is called, in the bar's menu, the filter chips and their
 * pickers alike: one name for one filter wherever search shows it.
 */
export const FILTER_NAMES = {
  global: 'Every room',
  rooms: 'In rooms',
  senders: 'From a person',
  mentions: 'Mentions a person',
  mentionedUser: 'Mentions you',
  mentionedRoom: 'Mentions @room',
  has: 'Has a picture, file, link…',
  domains: 'Links to a site',
  reactions: 'Reactions',
  after: 'After a date',
  before: 'Before a date',
} as const;

/** The search's own scope, the space or Home, as the bar's menu and the filters name it. */
export const allOfScope = (name: string): string => `All of ${name}`;
