/* eslint-disable no-await-in-loop, no-restricted-syntax */
import { Direction, MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { getMessageIndexClient } from './MessageIndexClient';
import { extractIndexableEvent } from './eventExtractor';
import type { BackfillJob } from './types';
import { perfSetContext } from '../../perf/perf';

const SCHEDULER_TICK_MS = 2000;
const BACKFILL_BATCH_SIZE = 50;
const RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000];

export class BackfillManager {
  private mx: MatrixClient;

  private schedulerTimer: number | null = null;

  private processing = false;

  private enabled = false;

  private activeRoomId: string | null = null;

  constructor(mx: MatrixClient) {
    this.mx = mx;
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
    const crypto = this.mx.getCrypto();
    const myUserId = this.mx.getUserId();
    if (!myUserId) {
      const retryAt = Date.now() + BackfillManager.getRetryDelayMs(job.failureCount);
      await client.blockBackfillJobRetry(job.jobId, retryAt, 'Missing user id');
      return;
    }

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

    let token = job.resumeToken ?? undefined;
    if (!token) {
      if (job.kind === 'gap') {
        await client.blockBackfillJobKeys(
          job.jobId,
          'Invalid gap job metadata (missing resume token). Toggle backfetch off/on to recreate.'
        );
        return;
      }

      const room = this.mx.getRoom(job.roomId);
      if (!room) {
        const retryAt = Date.now() + BackfillManager.getRetryDelayMs(job.failureCount);
        await client.blockBackfillJobRetry(job.jobId, retryAt, 'Room not found in client');
        return;
      }

      token = room.getLiveTimeline().getPaginationToken(Direction.Backward) ?? undefined;
      if (!token) {
        await client.completeBackfillJob(job.jobId);
        return;
      }
    }

    while (token && this.enabled) {
      try {
        const roomStatus = await client.getRoomStatus(job.roomId);
        if (!roomStatus?.backfetchEnabled) {
          return;
        }

        const response = (await this.mx.createMessagesRequest(
          job.roomId,
          token,
          BACKFILL_BATCH_SIZE,
          Direction.Backward,
          undefined
        )) as { chunk?: unknown[]; end?: string };

        const { chunk, end } = response;

        if (!chunk || chunk.length === 0) {
          await client.completeBackfillJob(job.jobId);
          return;
        }

        if (job.kind === 'gap' && gapTargetTs !== null) {
          const firstChunkTsRaw = (chunk[0] as { origin_server_ts?: unknown } | undefined)
            ?.origin_server_ts;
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

        let encryptedEvents = 0;
        let decryptionFailures = 0;
        let reachedStopEvent = false;
        let processedCount = 0;
        let indexedCount = 0;
        let indexedMessageCount = 0;
        let indexedReactionCount = 0;
        const events = [];

        for (const rawEvent of chunk) {
          const mEvent = new MatrixEvent(rawEvent as any);
          if (job.toEventId && mEvent.getId() === job.toEventId) {
            reachedStopEvent = true;
            break;
          }

          if (job.kind === 'gap' && gapTargetTs !== null) {
            const eventTs = mEvent.getTs();
            if (typeof eventTs === 'number' && Number.isFinite(eventTs) && eventTs < gapTargetTs) {
              await client.blockBackfillJobKeys(
                job.jobId,
                'Gap pagination moved older than the target event without finding it. Toggle backfetch off/on to recreate.'
              );
              return;
            }
          }

          processedCount += 1;

          if (mEvent.isEncrypted() && crypto) {
            encryptedEvents += 1;
            try {
              await mEvent.attemptDecryption(crypto as CryptoBackend, { isRetry: true });
            } catch {
              decryptionFailures += 1;
            }
          }

          const indexable = extractIndexableEvent(mEvent, myUserId);
          if (indexable) {
            indexedCount += 1;
            if (indexable.contentKind === 'reaction') {
              indexedReactionCount += 1;
            } else {
              indexedMessageCount += 1;
            }
            events.push(indexable);
          }
        }

        if (events.length > 0) {
          await client.indexEvents(events);
        }

        if (encryptedEvents > 0 && decryptionFailures === encryptedEvents) {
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
export function getBackfillManager(mx: MatrixClient): BackfillManager {
  if (!instance) {
    instance = new BackfillManager(mx);
  }
  return instance;
}

export function destroyBackfillManager(): void {
  instance?.destroy();
  instance = null;
}
