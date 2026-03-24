export type IndexableEvent = {
  eventId: string;
  roomId: string;
  sender: string;
  originServerTs: number;
  type: string;
  msgtype?: string;
  body?: string;
  formattedBody?: string;
  mentionsRoom: boolean;
  mentionsUser: boolean;
  mentionUserIds?: string[];
  threadRootId?: string;
  replyToEventId?: string;
  relationType?: string;
};

export type StoredMessage = {
  event_id: string;
  room_id: string;
  sender: string;
  origin_server_ts: number;
  type: string;
  msgtype: string | null;
  body: string | null;
  formatted_body: string | null;
  mentions_room: number;
  mentions_user: number;
  mention_user_ids: string | null;
  thread_root_id: string | null;
  reply_to_event_id: string | null;
  relation_type: string | null;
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
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

// Main thread → Worker
export type WorkerRequest =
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
      type: 'updateEventBody';
      eventId: string;
      body: string;
      formattedBody?: string;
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
      hasTypes?: string[];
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
      hasTypes?: string[];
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
      type: 'listMentions';
      roomId: string;
      limit: number;
      offset: number;
    }
  | { id: number; type: 'listIndexedRooms'; limit: number; offset: number }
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
    }
  | { id: number; type: 'completeBackfillJob'; jobId: number }
  | { id: number; type: 'blockBackfillJobRetry'; jobId: number; retryAt: number; error?: string }
  | { id: number; type: 'blockBackfillJobKeys'; jobId: number; error?: string }
  | { id: number; type: 'deleteRoomIndex'; roomId: string }
  | { id: number; type: 'deleteDatabase' }
  | { id: number; type: 'close' };

// Worker → Main thread
export type WorkerResponse =
  | { id: number; type: 'ok' }
  | { id: number; type: 'ok'; value: boolean }
  | { id: number; type: 'backfillJob'; job: BackfillJob | null }
  | { id: number; type: 'backfillJobs'; jobs: BackfillJob[] }
  | { id: number; type: 'storedMessage'; message: StoredMessage | null }
  | { id: number; type: 'searchResults'; results: StoredMessage[]; total: number }
  | { id: number; type: 'countResult'; count: number }
  | { id: number; type: 'senderResults'; senders: string[] }
  | { id: number; type: 'mentionResults'; results: StoredMessage[]; total: number }
  | { id: number; type: 'indexedRooms'; rooms: IndexedRoomStatus[]; total: number }
  | { id: number; type: 'roomStatus'; status: RoomIndexStatus | null }
  | { id: number; type: 'error'; message: string };
