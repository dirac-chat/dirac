/* eslint-disable no-await-in-loop, no-restricted-syntax */
import { getMessageIndexClient } from './MessageIndexClient';
import { extractIndexableEvent } from './eventExtractor';
import type { SourceEvent } from './eventExtractor';
import type { BackfillJob, IndexableEvent } from './types';
import { perfSetContext } from '../../perf/perf';

const SCHEDULER_TICK_MS = 2000;
const BACKFILL_BATCH_SIZE = 50;
const RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000];

/** A page of a room's history: the events newest first, and where to go on. */
export type HistoryPage = { events: SourceEvent[]; end?: string };

/** Where the history of the account's rooms comes from. */
export type HistorySource = {
  userId: string;
  /** Whether the room is one of the account's. */
  hasRoom: (roomId: string) => boolean;
  /** A page going back from `from`, or from the room's newest event. */
  history: (roomId: string, from: string | undefined, limit: number) => Promise<HistoryPage>;
};

const isSealed = (event: SourceEvent): boolean => event.type === 'm.room.encrypted';

/**
 * Fills the index with the history of the rooms that ask for it: page by
 * page, in the background, one room at a time. The jobs and their progress
 * live in the index, so the work goes on where it stopped after a restart.
 */
export class BackfillManager {
  private source: HistorySource;

  private schedulerTimer: number | null = null;

  private processing = false;

  private enabled = false;

  private activeRoomId: string | null = null;

  constructor(source: HistorySource) {
    this.source = source;
  }

  start(): void {
    this.enabled = true;
    if (this.schedulerTimer === null) {
      this.schedulerTimer = window.setInterval(() => {
        this.tick().catch(() => {
          // ignore scheduler wake errors in interval callback
        });
      }, SCHEDULER_TICK_MS);
    }
    this.tick().catch(() => {
      // ignore immediate wake errors on start
    });
  }

  stop(): void {
    this.enabled = false;
    if (this.schedulerTimer !== null) {
      window.clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  wake(): void {
    if (!this.enabled) return;
    this.tick().catch(() => {
      // ignore wake errors
    });
  }

  isRunning(roomId: string): boolean {
    return this.activeRoomId === roomId;
  }

  private static getRetryDelayMs(failureCount: number): number {
    const idx = Math.min(Math.max(failureCount, 0), RETRY_DELAYS_MS.length - 1);
    const base = RETRY_DELAYS_MS[idx];
    const jitter = Math.floor(base * 0.2 * Math.random());
    return base + jitter;
  }

  private async tick(): Promise<void> {
    if (!this.enabled || this.processing) return;

    const client = getMessageIndexClient();
    if (!client.isInitialized() || !client.isPersistentStorageAvailable()) {
      return;
    }

    this.processing = true;
    try {
      const job = await client.claimNextBackfillJob();
      if (!job) return;

      this.activeRoomId = job.roomId;
      perfSetContext('indexer', 'backfill');
      await this.runJob(job);
    } catch (err) {
      console.error('[BackfillManager] scheduler tick failed:', err);
    } finally {
      this.activeRoomId = null;
      this.processing = false;
      perfSetContext('indexer', 'idle');
    }
  }

  private async runJob(job: BackfillJob): Promise<void> {
    const client = getMessageIndexClient();
    const myUserId = this.source.userId;

    let gapTargetTs: number | null = null;
    if (job.kind === 'gap') {
      if (!job.fromEventId || !job.toEventId || !job.resumeToken) {
        await client.blockBackfillJobKeys(
          job.jobId,
          'Invalid gap job metadata (missing from/to/resume token). Toggle backfetch off/on to recreate.'
        );
        return;
      }

      const gapTarget = await client.getStoredMessage(job.roomId, job.toEventId);
      if (!gapTarget) {
        await client.blockBackfillJobKeys(
          job.jobId,
          'Gap job target event is missing from index. Toggle backfetch off/on to recreate.'
        );
        return;
      }
      gapTargetTs = gapTarget.origin_server_ts;
    }

    if (!this.source.hasRoom(job.roomId)) {
      const retryAt = Date.now() + BackfillManager.getRetryDelayMs(job.failureCount);
      await client.blockBackfillJobRetry(job.jobId, retryAt, 'Room not found in client');
      return;
    }

    // A job that has not started yet has no token: its first page goes back
    // from the room's newest event.
    let token = job.resumeToken ?? undefined;
    let firstPage = true;

    while ((token || firstPage) && this.enabled) {
      firstPage = false;
      try {
        const roomStatus = await client.getRoomStatus(job.roomId);
        if (!roomStatus?.backfetchEnabled) {
          return;
        }

        const { events: chunk, end } = await this.source.history(
          job.roomId,
          token,
          BACKFILL_BATCH_SIZE
        );

        if (chunk.length === 0) {
          await client.completeBackfillJob(job.jobId);
          return;
        }

        if (job.kind === 'gap' && gapTargetTs !== null) {
          const firstChunkTsRaw = chunk[0]?.origin_server_ts;
          const firstChunkTs =
            typeof firstChunkTsRaw === 'number' && Number.isFinite(firstChunkTsRaw)
              ? firstChunkTsRaw
              : null;
          if (firstChunkTs !== null && firstChunkTs < gapTargetTs) {
            await client.blockBackfillJobKeys(
              job.jobId,
              'Gap start token is older than the target range. Toggle backfetch off/on to recreate.'
            );
            return;
          }
        }

        let sealedEvents = 0;
        let readableEvents = 0;
        let reachedStopEvent = false;
        let processedCount = 0;
        let indexedCount = 0;
        let indexedMessageCount = 0;
        let indexedReactionCount = 0;
        const events: IndexableEvent[] = [];

        for (const event of chunk) {
          if (job.toEventId && event.event_id === job.toEventId) {
            reachedStopEvent = true;
            break;
          }

          if (job.kind === 'gap' && gapTargetTs !== null) {
            const eventTs = event.origin_server_ts;
            if (typeof eventTs === 'number' && Number.isFinite(eventTs) && eventTs < gapTargetTs) {
              await client.blockBackfillJobKeys(
                job.jobId,
                'Gap pagination moved older than the target event without finding it. Toggle backfetch off/on to recreate.'
              );
              return;
            }
          }

          processedCount += 1;

          // The backend hands over what this device can read as it reads it,
          // and what it cannot as it was sent.
          if (isSealed(event)) {
            sealedEvents += 1;
          } else {
            const indexable = extractIndexableEvent(event, job.roomId, myUserId);
            if (indexable) {
              readableEvents += 1;
              indexedCount += 1;
              if (indexable.contentKind === 'reaction') {
                indexedReactionCount += 1;
              } else {
                indexedMessageCount += 1;
              }
              events.push(indexable);
            }
          }
        }

        if (events.length > 0) {
          await client.indexEvents(events);
        }

        if (sealedEvents > 0 && readableEvents === 0) {
          await client.updateBackfillJobProgress(
            job.jobId,
            token ?? null,
            processedCount,
            indexedCount,
            indexedMessageCount,
            indexedReactionCount
          );
          await client.blockBackfillJobKeys(
            job.jobId,
            'Encrypted batch could not be decrypted. Toggle backfetch off/on to retry.'
          );
          return;
        }

        if (reachedStopEvent) {
          await client.updateBackfillJobProgress(
            job.jobId,
            token ?? null,
            processedCount,
            indexedCount,
            indexedMessageCount,
            indexedReactionCount
          );
          await client.completeBackfillJob(job.jobId);
          return;
        }

        token = end ?? undefined;
        await client.updateBackfillJobProgress(
          job.jobId,
          token ?? null,
          processedCount,
          indexedCount,
          indexedMessageCount,
          indexedReactionCount
        );

        if (!token) {
          await client.completeBackfillJob(job.jobId);
          return;
        }

        await new Promise((resolve) => {
          if (typeof requestIdleCallback !== 'undefined') {
            requestIdleCallback(resolve);
          } else {
            setTimeout(resolve, 50);
          }
        });
      } catch (err) {
        const status = await client.getRoomStatus(job.roomId).catch(() => null);
        if (!status?.backfetchEnabled) {
          return;
        }

        const retryAt = Date.now() + BackfillManager.getRetryDelayMs(job.failureCount);
        await client.blockBackfillJobRetry(
          job.jobId,
          retryAt,
          err instanceof Error ? err.message : String(err)
        );
        return;
      }
    }
  }

  destroy(): void {
    this.stop();
    this.processing = false;
    this.activeRoomId = null;
  }
}

let instance: BackfillManager | null = null;

/** Makes the account's backfill manager, replacing one of an account before. */
export function createBackfillManager(source: HistorySource): BackfillManager {
  instance?.destroy();
  instance = new BackfillManager(source);
  return instance;
}

/** The backfill manager while the indexer runs. */
export function getBackfillManager(): BackfillManager | null {
  return instance;
}

export function destroyBackfillManager(): void {
  instance?.destroy();
  instance = null;
}
