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

export type RoomIndexStatus = {
  roomId: string;
  backfetchEnabled: boolean;
  backwardToken: string | null;
  isBackwardComplete: boolean;
  syncHeadEventId: string | null;
  newestIndexedTs: number | null;
  oldestIndexedTs: number | null;
  eventCount: number;
};

// Main thread → Worker
export type WorkerRequest =
  | { id: number; type: 'init'; userId: string }
  | { id: number; type: 'indexEvents'; events: IndexableEvent[] }
  | { id: number; type: 'deleteEvent'; roomId: string; eventId: string }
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
      roomId: string;
      query: string;
      limit: number;
      offset: number;
    }
  | { id: number; type: 'getRoomStatus'; roomId: string }
  | { id: number; type: 'hasEvent'; roomId: string; eventId: string }
  | { id: number; type: 'setBackfetchEnabled'; roomId: string; enabled: boolean }
  | {
      id: number;
      type: 'updateRoomProgress';
      roomId: string;
      backwardToken: string;
      oldestTs: number;
      fullyBackfilled: boolean;
    }
  | { id: number; type: 'setSyncHead'; roomId: string; eventId: string }
  | { id: number; type: 'deleteRoomIndex'; roomId: string }
  | { id: number; type: 'deleteDatabase' }
  | { id: number; type: 'close' };

// Worker → Main thread
export type WorkerResponse =
  | { id: number; type: 'ok' }
  | { id: number; type: 'ok'; value: boolean }
  | { id: number; type: 'searchResults'; results: StoredMessage[]; total: number }
  | { id: number; type: 'roomStatus'; status: RoomIndexStatus | null }
  | { id: number; type: 'error'; message: string };
