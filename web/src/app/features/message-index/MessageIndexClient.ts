import type {
  BackfillJob,
  MentionBatch,
  MentionCursor,
  IndexedMentionPage,
  CustomEmojiAlias,
  IndexedRoomStatusPage,
  IndexableEvent,
  ReactionSearchFilter,
  RoomIndexStatus,
  SearchMatchDebug,
  StoredMessageDebug,
  StoredMessage,
  WorkerResponse,
} from './types';

type PendingRequest = {
  resolve: (value: WorkerResponse) => void;
  reject: (error: Error) => void;
};

export class MessageIndexClient {
  private worker: Worker | null = null;

  private nextId = 1;

  private pending = new Map<number, PendingRequest>();

  private initPromise: Promise<void> | null = null;

  private persistentStorageAvailable: boolean | null = null;

  // Whether the worker has answered the `init`: until then it cannot say
  // what storage it has.
  private ready = false;

  // The account whose index is open. Each account has an index of its own.
  private userId: string | null = null;

  async init(userId: string): Promise<void> {
    if (this.initPromise && this.userId === userId) return this.initPromise;

    // Another account was here before: its index is closed first.
    const previous = this.initPromise ? this.close() : Promise.resolve();
    this.userId = userId;
    const opening = previous.then(async () => {
      this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
        const response = e.data;
        const pending = this.pending.get(response.id);
        if (!pending) return;
        this.pending.delete(response.id);

        if (response.type === 'error') {
          pending.reject(new Error(response.message));
        } else {
          pending.resolve(response);
        }
      };

      const response = await this.request({ type: 'init', userId });
      if (response.type === 'ok' && 'value' in response && typeof response.value === 'boolean') {
        this.persistentStorageAvailable = response.value;
      } else {
        this.persistentStorageAvailable = null;
      }
      this.ready = true;
    });
    this.initPromise = opening;

    return opening;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private request(
    msg: Record<string, any> & { type: string },
    signal?: AbortSignal
  ): Promise<WorkerResponse> {
    // eslint-disable-next-line prefer-destructuring
    const worker = this.worker;
    if (!worker) return Promise.reject(new Error('Worker not initialized'));
    if (signal?.aborted) return Promise.reject(new DOMException('Cancelled', 'AbortError'));

    const id = this.nextId;
    this.nextId += 1;
    return new Promise<WorkerResponse>((resolve, reject) => {
      const abort = () => {
        this.pending.delete(id);
        worker.postMessage({ type: 'cancel', id: 0, requestId: id });
        reject(new DOMException('Cancelled', 'AbortError'));
      };
      signal?.addEventListener('abort', abort, { once: true });
      const cleanup = () => signal?.removeEventListener('abort', abort);
      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      try {
        worker.postMessage({ ...msg, id });
      } catch (err) {
        cleanup();
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async indexEvents(events: IndexableEvent[]): Promise<void> {
    await this.request({ type: 'indexEvents', events });
  }

  async deleteEvent(roomId: string, eventId: string): Promise<void> {
    await this.request({ type: 'deleteEvent', roomId, eventId });
  }

  async replaceEventId(roomId: string, oldEventId: string, newEventId: string): Promise<void> {
    await this.request({ type: 'replaceEventId', roomId, oldEventId, newEventId });
  }

  async updateEventContent(eventId: string, content: Record<string, unknown>): Promise<void> {
    await this.request({ type: 'updateEventContent', eventId, content });
  }

  async search(
    roomIds: string[],
    query: string,
    orderBy?: string,
    limit?: number,
    pageToken?: string,
    senders?: string[],
    mentionedUser?: boolean,
    mentionedRoom?: boolean,
    mentionedUserIds?: string[],
    domains?: string[],
    hasTypes?: string[],
    reactions?: ReactionSearchFilter,
    afterTs?: number,
    beforeTs?: number,
    signal?: AbortSignal
  ): Promise<{ results: StoredMessage[]; hasMore: boolean }> {
    const response = await this.request(
      {
        type: 'search',
        roomIds,
        query,
        orderBy,
        limit: limit ?? 20,
        pageToken,
        senders,
        mentionedUser,
        mentionedRoom,
        mentionedUserIds,
        domains,
        hasTypes,
        reactions,
        afterTs,
        beforeTs,
      },
      signal
    );
    if (response.type === 'searchResults') {
      return { results: response.results, hasMore: response.hasMore };
    }
    throw new Error('Unexpected response type');
  }

  async searchCount(
    roomIds: string[],
    query: string,
    senders?: string[],
    mentionedUser?: boolean,
    mentionedRoom?: boolean,
    mentionedUserIds?: string[],
    domains?: string[],
    hasTypes?: string[],
    reactions?: ReactionSearchFilter,
    afterTs?: number,
    beforeTs?: number,
    signal?: AbortSignal
  ): Promise<number> {
    const response = await this.request(
      {
        type: 'searchCount',
        roomIds,
        query,
        senders,
        mentionedUser,
        mentionedRoom,
        mentionedUserIds,
        domains,
        hasTypes,
        reactions,
        afterTs,
        beforeTs,
      },
      signal
    );
    if (response.type === 'countResult') {
      return response.count;
    }
    throw new Error('Unexpected response type');
  }

  async searchSenders(roomIds: string[], query: string | undefined, limit = 50): Promise<string[]> {
    const response = await this.request({ type: 'searchSenders', roomIds, query, limit });
    if (response.type === 'senderResults') {
      return response.senders;
    }
    throw new Error('Unexpected response type');
  }

  async searchMentionedUsers(
    roomIds: string[],
    query: string | undefined,
    limit = 50
  ): Promise<string[]> {
    const response = await this.request({ type: 'searchMentionedUsers', roomIds, query, limit });
    if (response.type === 'mentionedUserResults') {
      return response.userIds;
    }
    throw new Error('Unexpected response type');
  }

  async searchReactionSenders(
    roomIds: string[],
    query: string | undefined,
    limit = 50
  ): Promise<string[]> {
    const response = await this.request({ type: 'searchReactionSenders', roomIds, query, limit });
    if (response.type === 'reactionSenderResults') {
      return response.senders;
    }
    throw new Error('Unexpected response type');
  }

  async searchUrlDomains(
    roomIds: string[],
    query: string | undefined,
    limit = 50
  ): Promise<string[]> {
    const response = await this.request({ type: 'searchUrlDomains', roomIds, query, limit });
    if (response.type === 'urlDomainResults') {
      return response.domains;
    }
    throw new Error('Unexpected response type');
  }

  async scanMentions(
    roomId: string,
    limit: number,
    cursor?: MentionCursor,
    newerThan?: MentionCursor,
    version?: string,
    scannedFrom?: MentionCursor
  ): Promise<MentionBatch> {
    const response = await this.request({
      type: 'scanMentions',
      roomId,
      limit,
      cursor,
      newerThan,
      version,
      scannedFrom,
    });
    if (response.type === 'mentionBatch') return response.batch;
    throw new Error('Unexpected response type');
  }

  async mentionPage(
    roomId: string,
    names: string[],
    limit?: number,
    cursor?: MentionCursor,
    signal?: AbortSignal
  ): Promise<IndexedMentionPage> {
    const response = await this.request(
      { type: 'mentionPage', roomId, names, limit: limit ?? 20, cursor },
      signal
    );
    if (response.type === 'mentionPage') return response.page;
    throw new Error('Unexpected response type');
  }

  async lookupCustomEmoji(shortcodeQuery: string, limit = 20): Promise<CustomEmojiAlias[]> {
    const response = await this.request({ type: 'lookupCustomEmoji', shortcodeQuery, limit });
    if (response.type === 'customEmojiResults') {
      return response.aliases;
    }
    throw new Error('Unexpected response type');
  }

  async getRoomStatus(roomId: string): Promise<RoomIndexStatus | null> {
    const response = await this.request({ type: 'getRoomStatus', roomId });
    if (response.type === 'roomStatus') {
      return response.status;
    }
    throw new Error('Unexpected response type');
  }

  async listIndexedRooms(limit: number, offset: number): Promise<IndexedRoomStatusPage> {
    const response = await this.request({ type: 'listIndexedRooms', limit, offset });
    if (response.type === 'indexedRooms') {
      return { rooms: response.rooms, total: response.total };
    }
    throw new Error('Unexpected response type');
  }

  async getIndexedRoomPosition(roomId: string): Promise<number | null> {
    const response = await this.request({ type: 'getIndexedRoomPosition', roomId });
    if (response.type === 'indexedRoomPosition') {
      return response.position;
    }
    throw new Error('Unexpected response type');
  }

  async hasEvent(roomId: string, eventId: string): Promise<boolean> {
    const response = await this.request({ type: 'hasEvent', roomId, eventId });
    if (response.type === 'ok' && 'value' in response) {
      return response.value as boolean;
    }
    return false;
  }

  async setBackfetchEnabled(
    roomId: string,
    enabled: boolean,
    latestEventId?: string
  ): Promise<void> {
    await this.request({ type: 'setBackfetchEnabled', roomId, enabled, latestEventId });
  }

  async updateRoomProgress(
    roomId: string,
    backwardToken: string,
    oldestTs: number,
    fullyBackfilled: boolean
  ): Promise<void> {
    await this.request({
      type: 'updateRoomProgress',
      roomId,
      backwardToken,
      oldestTs,
      fullyBackfilled,
    });
  }

  async setSyncHead(roomId: string, eventId: string): Promise<void> {
    await this.request({ type: 'setSyncHead', roomId, eventId });
  }

  async scheduleGapAndAdvanceSyncHead(
    roomId: string,
    oldestEventId: string,
    newestEventId: string,
    resumeToken: string | null
  ): Promise<void> {
    await this.request({
      type: 'scheduleGapAndAdvanceSyncHead',
      roomId,
      oldestEventId,
      newestEventId,
      resumeToken,
    });
  }

  async listRoomBackfillJobs(roomId: string): Promise<BackfillJob[]> {
    const response = await this.request({ type: 'listRoomBackfillJobs', roomId });
    if (response.type === 'backfillJobs') {
      return response.jobs;
    }
    throw new Error('Unexpected response type');
  }

  async claimNextBackfillJob(): Promise<BackfillJob | null> {
    const response = await this.request({ type: 'claimNextBackfillJob' });
    if (response.type === 'backfillJob') {
      return response.job;
    }
    throw new Error('Unexpected response type');
  }

  async getStoredMessage(roomId: string, eventId: string): Promise<StoredMessage | null> {
    const response = await this.request({ type: 'getStoredMessage', roomId, eventId });
    if (response.type === 'storedMessage') {
      return response.message;
    }
    throw new Error('Unexpected response type');
  }

  async getStoredMessageDebug(roomId: string, eventId: string): Promise<StoredMessageDebug> {
    const response = await this.request({ type: 'getStoredMessageDebug', roomId, eventId });
    if (response.type === 'storedMessageDebug') {
      return response.debug;
    }
    throw new Error('Unexpected response type');
  }

  async debugSearchMatch(
    roomId: string,
    eventId: string,
    query: string
  ): Promise<SearchMatchDebug> {
    const response = await this.request({ type: 'debugSearchMatch', roomId, eventId, query });
    if (response.type === 'searchMatchDebug') {
      return response.debug;
    }
    throw new Error('Unexpected response type');
  }

  async rebuildEventsFts(): Promise<void> {
    await this.request({ type: 'rebuildEventsFts' });
  }

  async updateBackfillJobProgress(
    jobId: number,
    resumeToken: string | null,
    processedCountDelta = 0,
    indexedCountDelta = 0,
    indexedMessageCountDelta = 0,
    indexedReactionCountDelta = 0
  ): Promise<void> {
    await this.request({
      type: 'updateBackfillJobProgress',
      jobId,
      resumeToken,
      processedCountDelta,
      indexedCountDelta,
      indexedMessageCountDelta,
      indexedReactionCountDelta,
    });
  }

  async completeBackfillJob(jobId: number): Promise<void> {
    await this.request({ type: 'completeBackfillJob', jobId });
  }

  async blockBackfillJobRetry(jobId: number, retryAt: number, error?: string): Promise<void> {
    await this.request({ type: 'blockBackfillJobRetry', jobId, retryAt, error });
  }

  async blockBackfillJobKeys(jobId: number, error?: string): Promise<void> {
    await this.request({ type: 'blockBackfillJobKeys', jobId, error });
  }

  async deleteRoomIndex(roomId: string): Promise<void> {
    await this.request({ type: 'deleteRoomIndex', roomId });
  }

  async deleteDatabase(): Promise<void> {
    await this.request({ type: 'deleteDatabase' });
  }

  async close(): Promise<void> {
    const closing = this.initPromise;
    const { worker } = this;
    this.ready = false;
    try {
      await this.request({ type: 'close' });
    } catch {
      // ignore errors on close
    }
    worker?.terminate();
    if (this.worker === worker) this.worker = null;
    // An `init` for another account may have been asked for meanwhile.
    if (this.initPromise === closing) {
      this.initPromise = null;
      this.userId = null;
    }
    this.persistentStorageAvailable = null;
    this.pending.forEach(({ reject }) => reject(new Error('Message index closed')));
    this.pending.clear();
  }

  /**
   * Whether `init` has finished. While it is under way the answer is no, and
   * a caller that goes on to `init` waits for the one in progress.
   */
  isInitialized(): boolean {
    return this.ready;
  }

  isPersistentStorageAvailable(): boolean {
    return this.persistentStorageAvailable === true;
  }
}

// Singleton instance
let instance: MessageIndexClient | null = null;
export function getMessageIndexClient(): MessageIndexClient {
  if (!instance) {
    instance = new MessageIndexClient();
  }
  return instance;
}
