import { MatrixClient, Direction, MatrixEvent } from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { getMessageIndexClient } from './MessageIndexClient';
import { extractIndexableEvent } from './eventExtractor';

type BackfillJob = {
  roomId: string;
  running: boolean;
  cancelled: boolean;
  paused: boolean;
  onProgress?: (indexed: number, done: boolean) => void;
  startFromLiveToken?: boolean;
  stopAtEventId?: string;
  persistRoomProgress: boolean;
};

export class BackfillManager {
  private jobs = new Map<string, BackfillJob>();

  private mx: MatrixClient;

  private activeRoomId: string | null = null;

  constructor(mx: MatrixClient) {
    this.mx = mx;

    // Pause on tab hidden, resume on visible
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          this.pauseAll();
        } else {
          this.resumeAll();
        }
      });
    }
  }

  async startBackfill(
    roomId: string,
    onProgress?: (indexed: number, done: boolean) => void
  ): Promise<void> {
    const existingJob = this.jobs.get(roomId);
    if (existingJob?.running) {
      return; // already running
    }

    const job: BackfillJob = {
      roomId,
      running: true,
      cancelled: false,
      paused: false,
      onProgress,
      persistRoomProgress: true,
    };
    this.jobs.set(roomId, job);
    this.activeRoomId = roomId;

    const client = getMessageIndexClient();
    await client.setBackfetchEnabled(roomId, true);

    try {
      await this.runBackwardFill(job);
    } finally {
      job.running = false;
      if (this.activeRoomId === roomId) {
        this.activeRoomId = null;
      }
    }
  }

  async startGapFill(
    roomId: string,
    stopAtEventId: string,
    onProgress?: (indexed: number, done: boolean) => void
  ): Promise<void> {
    const existingJob = this.jobs.get(roomId);
    if (existingJob?.running) {
      return;
    }

    const job: BackfillJob = {
      roomId,
      running: true,
      cancelled: false,
      paused: false,
      onProgress,
      startFromLiveToken: true,
      stopAtEventId,
      persistRoomProgress: false,
    };
    this.jobs.set(roomId, job);
    this.activeRoomId = roomId;

    try {
      await this.runBackwardFill(job);
    } finally {
      job.running = false;
      if (this.activeRoomId === roomId) {
        this.activeRoomId = null;
      }
    }
  }

  private async runBackwardFill(job: BackfillJob): Promise<void> {
    const client = getMessageIndexClient();
    const crypto = this.mx.getCrypto();
    const myUserId = this.mx.getUserId();
    if (!myUserId) return;

    // Get current room status to find where we left off
    const status = await client.getRoomStatus(job.roomId);
    let token = job.startFromLiveToken ? undefined : status?.backwardToken;
    let totalIndexed = status?.eventCount ?? 0;

    // If no token yet, start from the live timeline
    if (!token) {
      const room = this.mx.getRoom(job.roomId);
      if (!room) return;
      const timeline = room.getLiveTimeline();
      token = timeline.getPaginationToken(Direction.Backward) ?? undefined;

      if (!token) {
        // No pagination token — room is already fully loaded
        job.onProgress?.(totalIndexed, true);
        return;
      }
    }

    const batchSize = 50;
    let consecutiveDecryptionFailures = 0;
    const FAILURE_THRESHOLD = 5; // batches of all-failed decryptions

    while (token && !job.cancelled) {
      // Wait if paused
      while (job.paused && !job.cancelled) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (job.cancelled) break;

      try {
        const response: any = await this.mx.createMessagesRequest(
          job.roomId,
          token,
          batchSize,
          Direction.Backward,
          undefined
        );

        const chunk: any[] | undefined = response.chunk;
        const end: string | undefined = response.end;

        if (!chunk || chunk.length === 0) {
          // Reached the beginning of the room
          if (job.persistRoomProgress) {
            await client.updateRoomProgress(job.roomId, token, Date.now(), true);
          }
          job.onProgress?.(totalIndexed, true);
          return;
        }

        // Attempt decryption
        let decryptionFailures = 0;
        let reachedStopEvent = false;
        const events = [];
        for (const rawEvent of chunk) {
          const mEvent = new MatrixEvent(rawEvent);
          if (job.stopAtEventId && mEvent.getId() === job.stopAtEventId) {
            reachedStopEvent = true;
          }
          if (mEvent.isEncrypted() && crypto) {
            try {
              await mEvent.attemptDecryption(crypto as CryptoBackend, { isRetry: true });
            } catch {
              decryptionFailures++;
            }
          }

          const indexable = extractIndexableEvent(mEvent, myUserId);
          if (indexable) {
            events.push(indexable);
          }
        }

        // Index the batch
        if (events.length > 0) {
          await client.indexEvents(events);
          totalIndexed += events.length;
        }

        // Check decryption threshold
        if (decryptionFailures === chunk.length) {
          consecutiveDecryptionFailures++;
          if (consecutiveDecryptionFailures >= FAILURE_THRESHOLD) {
            // Hit the decryption threshold — all events failing to decrypt
            const oldestTs = events.length > 0
              ? Math.min(...events.map((e) => e.originServerTs))
              : Date.now();
            if (job.persistRoomProgress) {
              await client.updateRoomProgress(job.roomId, token, oldestTs, true);
            }
            job.onProgress?.(totalIndexed, true);
            return;
          }
        } else {
          consecutiveDecryptionFailures = 0;
        }

        // Update progress
        const oldestTs = events.length > 0
          ? Math.min(...events.map((e) => e.originServerTs))
          : Date.now();
        if (job.persistRoomProgress) {
          await client.updateRoomProgress(
            job.roomId,
            end ?? token,
            oldestTs,
            !end
          );
        }
        job.onProgress?.(totalIndexed, !end);

        if (reachedStopEvent) {
          job.onProgress?.(totalIndexed, true);
          return;
        }

        token = end ?? undefined;

        // Yield to avoid blocking
        await new Promise((resolve) => {
          if (typeof requestIdleCallback !== 'undefined') {
            requestIdleCallback(resolve);
          } else {
            setTimeout(resolve, 50);
          }
        });
      } catch (err) {
        console.error('[BackfillManager] Error during backfill:', err);
        // Wait before retrying
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }

    if (!token) {
      job.onProgress?.(totalIndexed, true);
    }
  }

  stopBackfill(roomId: string): void {
    const job = this.jobs.get(roomId);
    if (job) {
      job.cancelled = true;
    }
  }

  pauseAll(): void {
    for (const job of this.jobs.values()) {
      if (job.running) {
        job.paused = true;
      }
    }
  }

  resumeAll(): void {
    for (const job of this.jobs.values()) {
      job.paused = false;
    }
  }

  isRunning(roomId: string): boolean {
    const job = this.jobs.get(roomId);
    return !!job?.running;
  }

  destroy(): void {
    for (const job of this.jobs.values()) {
      job.cancelled = true;
    }
    this.jobs.clear();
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
