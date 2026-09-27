export type ContentKind = 'message' | 'sticker' | 'poll' | 'reaction';

export type MentionRecord = {
  userId: string;
};

export type UrlRecord = {
  url: string;
  domain?: string;
};

export type MediaKind = 'image' | 'video' | 'audio' | 'file' | 'sticker';

export type MediaRecord = {
  mediaKind: MediaKind;
  body?: string;
  filename?: string;
  mimeType?: string;
  size?: number;
  width?: number;
  height?: number;
  duration?: number;
  mxcUrl?: string;
  encryptedFile?: Record<string, unknown>;
  thumbnailMxcUrl?: string;
  thumbnailFile?: Record<string, unknown>;
  thumbnailInfo?: Record<string, unknown>;
  blurhash?: string;
  spoiler: boolean;
  spoilerReason?: string;
};

export type PollRecord = {
  question: string;
  answers: string[];
  maxSelections?: number;
  pollKind?: string;
  isUndisclosed: boolean;
};

export type ReactionKind = 'unicode' | 'custom';

export type ReactionRecord = {
  targetEventId: string;
  reactionKind: ReactionKind;
  reactionCanonicalKey: string;
  reactionUnicode?: string;
  reactionMxcUrl?: string;
  shortcode?: string;
};

export type IndexableEvent = {
  eventId: string;
  roomId: string;
  sender: string;
  originServerTs: number;
  type: string;
  contentKind: ContentKind;
  msgtype?: string;
  body?: string;
  formattedBody?: string;
  searchText?: string;
  effectiveContent: Record<string, unknown>;
  mentionsRoom: boolean;
  mentionsUser: boolean;
  mentions: MentionRecord[];
  threadRootId?: string;
  replyToEventId?: string;
  relationType?: string;
  hasUrl: boolean;
  hasMedia: boolean;
  hasAttachment: boolean;
  hasPoll: boolean;
  hasSticker: boolean;
  urls: UrlRecord[];
  media?: MediaRecord;
  poll?: PollRecord;
  reaction?: ReactionRecord;
};

export type StoredReactionSummary = {
  reactionCanonicalKey: string;
  reactionKind: ReactionKind;
  reactionUnicode?: string;
  reactionMxcUrl?: string;
  shortcode?: string;
  count: number;
  latestTs: number;
};

export type StoredMessage = {
  row_id?: number | null;
  event_id: string;
  room_id: string;
  sender: string;
  origin_server_ts: number;
  type: string;
  msgtype: string | null;
  content_kind: Exclude<ContentKind, 'reaction'>;
  search_text?: string | null;
  body: string | null;
  formatted_body: string | null;
  effective_content_json: string;
  mentions_room: number;
  mentions_user: number;
  thread_root_id: string | null;
  reply_to_event_id: string | null;
  relation_type: string | null;
  has_url: number;
  has_media: number;
  has_attachment: number;
  has_poll: number;
  has_sticker: number;
  reaction_summaries?: StoredReactionSummary[];
};

export type StoredMessageDebug = {
  message: StoredMessage | null;
  fts_search_text: string | null;
};

export type SearchMatchDebug = {
  query: string;
  matches: boolean;
};

export type CustomEmojiAlias = {
  reactionMxcUrl: string;
  shortcode: string;
  usageCount: number;
  lastSeenTs: number;
};

export type ReactionSearchPredicate = {
  reactions?: Array<{
    canonicalKey: string;
    reactionKind?: ReactionKind;
    reactionUnicode?: string;
    reactionMxcUrl?: string;
    shortcode?: string;
  }>;
  sender?: string;
};

export type BackfillJobKind = 'main' | 'gap';

export type BackfillJobStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'blocked_keys'
  | 'blocked_retry'
  | 'completed'
  | 'failed';

export type RoomIndexStatus = {
  roomId: string;
  backfetchEnabled: boolean;
  backwardToken: string | null;
  isBackwardComplete: boolean;
  syncHeadEventId: string | null;
  newestIndexedTs: number | null;
  oldestIndexedTs: number | null;
  eventCount: number;
  pendingJobs: number;
  runningJobs: number;
  blockedJobs: number;
  mainJobStatus: BackfillJobStatus | null;
};

export type IndexedRoomStatus = RoomIndexStatus;

export type IndexedRoomStatusPage = {
  rooms: IndexedRoomStatus[];
  total: number;
};

export type BackfillJob = {
  jobId: number;
  roomId: string;
  kind: BackfillJobKind;
  status: BackfillJobStatus;
  fromEventId: string | null;
  toEventId: string | null;
  resumeToken: string | null;
  retryAt: number | null;
  failureCount: number;
  processedEventCount: number;
  indexedEventCount: number;
  indexedMessageCount: number;
  indexedReactionCount: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

export type ReactionSearchFilter = {
  predicates: ReactionSearchPredicate[];
};

// Main thread → Worker
export type SearchOptions = {
  roomIds: string[];
  query: string;
  senders?: string[];
  mentionedUser?: boolean;
  mentionedRoom?: boolean;
  mentionedUserIds?: string[];
  domains?: string[];
  hasTypes?: string[];
  reactions?: ReactionSearchFilter;
  afterTs?: number;
  beforeTs?: number;
};

export type MentionCursor = { ts: number; eventId: string };
export type IndexedMentionPage = {
  mentions: { eventId: string; originServerTs: number }[];
  cursor?: MentionCursor;
  hasMore: boolean;
};
export type MentionScanRow = {
  eventId: string;
  originServerTs: number;
  sender: string;
  content: string;
};
export type MentionBatch = {
  hasOlder?: boolean;
  rows: MentionScanRow[];
  cursor?: MentionCursor;
  hasMore: boolean;
  version: string;
  reset: boolean;
};

export type WorkerRequest =
  | {
      id: number;
      type: 'mentionPage';
      roomId: string;
      names: string[];
      limit: number;
      cursor?: MentionCursor;
    }
  | { id: number; type: 'cancel'; requestId: number }
  | {
      id: number;
      type: 'scanMentions';
      roomId: string;
      limit: number;
      cursor?: MentionCursor;
      newerThan?: MentionCursor;
      scannedFrom?: MentionCursor;
      version?: string;
    }
  | { id: number; type: 'init'; userId: string }
  | { id: number; type: 'indexEvents'; events: IndexableEvent[] }
  | { id: number; type: 'deleteEvent'; roomId: string; eventId: string }
  | {
      id: number;
      type: 'replaceEventId';
      roomId: string;
      oldEventId: string;
      newEventId: string;
    }
  | {
      id: number;
      type: 'updateEventContent';
      eventId: string;
      content: Record<string, unknown>;
    }
  | {
      id: number;
      type: 'search';
      roomIds: string[];
      query: string;
      orderBy?: string;
      senders?: string[];
      mentionedUser?: boolean;
      mentionedRoom?: boolean;
      mentionedUserIds?: string[];
      domains?: string[];
      hasTypes?: string[];
      reactions?: ReactionSearchFilter;
      afterTs?: number;
      beforeTs?: number;
      limit: number;
      pageToken?: string;
    }
  | {
      id: number;
      type: 'searchCount';
      roomIds: string[];
      query: string;
      senders?: string[];
      mentionedUser?: boolean;
      mentionedRoom?: boolean;
      mentionedUserIds?: string[];
      domains?: string[];
      hasTypes?: string[];
      reactions?: ReactionSearchFilter;
      afterTs?: number;
      beforeTs?: number;
    }
  | {
      id: number;
      type: 'searchSenders';
      roomIds: string[];
      query?: string;
      limit: number;
    }
  | {
      id: number;
      type: 'searchMentionedUsers';
      roomIds: string[];
      query?: string;
      limit: number;
    }
  | {
      id: number;
      type: 'searchReactionSenders';
      roomIds: string[];
      query?: string;
      limit: number;
    }
  | {
      id: number;
      type: 'searchUrlDomains';
      roomIds: string[];
      query?: string;
      limit: number;
    }
  | { id: number; type: 'getStoredMessageDebug'; roomId: string; eventId: string }
  | { id: number; type: 'debugSearchMatch'; roomId: string; eventId: string; query: string }
  | { id: number; type: 'rebuildEventsFts' }
  | {
      id: number;
      type: 'lookupCustomEmoji';
      shortcodeQuery: string;
      limit: number;
    }
  | { id: number; type: 'listIndexedRooms'; limit: number; offset: number }
  | { id: number; type: 'getIndexedRoomPosition'; roomId: string }
  | { id: number; type: 'getRoomStatus'; roomId: string }
  | { id: number; type: 'hasEvent'; roomId: string; eventId: string }
  | {
      id: number;
      type: 'setBackfetchEnabled';
      roomId: string;
      enabled: boolean;
      latestEventId?: string;
    }
  | {
      id: number;
      type: 'updateRoomProgress';
      roomId: string;
      backwardToken: string;
      oldestTs: number;
      fullyBackfilled: boolean;
    }
  | { id: number; type: 'setSyncHead'; roomId: string; eventId: string }
  | {
      id: number;
      type: 'scheduleGapAndAdvanceSyncHead';
      roomId: string;
      oldestEventId: string;
      newestEventId: string;
      resumeToken: string | null;
    }
  | { id: number; type: 'listRoomBackfillJobs'; roomId: string }
  | { id: number; type: 'getStoredMessage'; roomId: string; eventId: string }
  | { id: number; type: 'claimNextBackfillJob' }
  | {
      id: number;
      type: 'updateBackfillJobProgress';
      jobId: number;
      resumeToken: string | null;
      processedCountDelta?: number;
      indexedCountDelta?: number;
      indexedMessageCountDelta?: number;
      indexedReactionCountDelta?: number;
    }
  | { id: number; type: 'completeBackfillJob'; jobId: number }
  | { id: number; type: 'blockBackfillJobRetry'; jobId: number; retryAt: number; error?: string }
  | { id: number; type: 'blockBackfillJobKeys'; jobId: number; error?: string }
  | { id: number; type: 'deleteRoomIndex'; roomId: string }
  | { id: number; type: 'deleteDatabase' }
  | { id: number; type: 'close' };

// Worker → Main thread
export type WorkerResponse =
  | { id: number; type: 'mentionPage'; page: IndexedMentionPage }
  | { id: number; type: 'ok' }
  | { id: number; type: 'ok'; value: boolean }
  | { id: number; type: 'backfillJob'; job: BackfillJob | null }
  | { id: number; type: 'backfillJobs'; jobs: BackfillJob[] }
  | { id: number; type: 'storedMessage'; message: StoredMessage | null }
  | { id: number; type: 'storedMessageDebug'; debug: StoredMessageDebug }
  | { id: number; type: 'searchMatchDebug'; debug: SearchMatchDebug }
  | { id: number; type: 'searchResults'; results: StoredMessage[]; hasMore: boolean }
  | { id: number; type: 'mentionBatch'; batch: MentionBatch }
  | { id: number; type: 'countResult'; count: number }
  | { id: number; type: 'senderResults'; senders: string[] }
  | { id: number; type: 'mentionedUserResults'; userIds: string[] }
  | { id: number; type: 'reactionSenderResults'; senders: string[] }
  | { id: number; type: 'urlDomainResults'; domains: string[] }
  | { id: number; type: 'customEmojiResults'; aliases: CustomEmojiAlias[] }
  | { id: number; type: 'indexedRooms'; rooms: IndexedRoomStatus[]; total: number }
  | { id: number; type: 'indexedRoomPosition'; position: number | null }
  | { id: number; type: 'roomStatus'; status: RoomIndexStatus | null }
  | { id: number; type: 'error'; message: string };
