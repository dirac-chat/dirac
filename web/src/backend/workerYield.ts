import { SENDING_LOCK, WAITS_FOR_CALL, WAITS_FOR_SENDS } from './workerControl';

/**
 * When a worker stops for a newer build of the app (`worker.ts`). It waits
 * for a call in one of its tabs to end, and for the messages and uploads in
 * hand in any tab, which stopping would cut off.
 *
 * Each worker of a build decides by itself, but their tabs do not: a tab
 * leaves the hub and every account's worker at once, as soon as one of them
 * stopped (`WebTransport.moveTo`). So the first to stop tells the others
 * (`left`), and these wait for nothing more. What a tab has in hand from
 * then on is for the newer build's worker, which cannot start before the
 * older one of its name let go: each would wait for the other.
 */
export class WorkerYield<Port> {
  private readonly holds = new Set<Port>();

  /** Asked to stop, and waiting for the tabs in a call to let go. */
  private waitsForCall = false;

  /** Asked to stop, and waiting for what the tabs have in hand. */
  private waitsForSends = false;

  /** The tabs have left this build's workers. */
  private tabsLeft = false;

  private stopped = false;

  /** Tells the newer build that this worker waits for what is in hand. */
  private telling: ReturnType<typeof setTimeout> | undefined;

  private readonly options: {
    locks: LockManager | undefined;
    /** Tells the newer build's worker, whose tabs say why they wait. */
    tellNewer: (message: Record<string, true>) => void;
    /** Stops the worker. Called once. */
    stop: () => void;
  };

  constructor(options: WorkerYield<Port>['options']) {
    this.options = options;
  }

  /** The tab is in a call, on this worker. */
  hold(port: Port): void {
    this.holds.add(port);
  }

  /** The tab left its call, or is gone. */
  release(port: Port): void {
    this.holds.delete(port);
    if (this.waitsForCall && this.holds.size === 0) {
      this.waitsForCall = false;
      this.supersede();
    }
  }

  /** Another worker of this build stopped, and the tabs left them all. */
  left(): void {
    this.tabsLeft = true;
    if (this.waitsForCall || this.waitsForSends) this.stop();
  }

  /** A newer build runs: stops for it, once nothing would be cut off unless `now`. */
  supersede(now = false): void {
    if (this.stopped) return;
    const { locks, tellNewer } = this.options;
    if (now || this.tabsLeft) {
      this.stop();
      return;
    }
    if (this.holds.size > 0) {
      this.waitsForCall = true;
      tellNewer({ [WAITS_FOR_CALL]: true });
      return;
    }
    if (!locks) {
      this.stop();
      return;
    }
    if (this.waitsForSends) return;
    this.waitsForSends = true;
    // Said only if it has to wait: the lock comes at once when nothing is in hand.
    this.telling = setTimeout(() => tellNewer({ [WAITS_FOR_SENDS]: true }), 1_000);
    const over = () => {
      clearTimeout(this.telling);
      this.waitsForSends = false;
    };
    locks
      .request(SENDING_LOCK, () => {
        over();
        if (this.holds.size > 0) this.supersede();
        else this.stop();
      })
      .catch(() => {
        over();
        this.stop();
      });
  }

  private stop() {
    if (this.stopped) return;
    this.stopped = true;
    // Stopped for another reason than the lock, it waits for nothing.
    clearTimeout(this.telling);
    this.options.stop();
  }
}

/**
 * For an account's worker that an older one of its name keeps waiting for
 * what the tabs have in hand. This worker runs only once the newer build's
 * hub does, so the older build's hub has stopped and its tabs have left: what
 * is in hand waits for this worker, and the older one, of a build from before
 * `WorkerYield.left`, would wait for it for good. Taking the lock from the
 * tabs lets the older worker have it next, and stop. A tab with something in
 * hand asks for the lock again (`updateHold.ts`).
 *
 * Every other request that waits for the lock gets its turn as well before
 * the tabs have it again: a tab about to reload for the update
 * (`noSendsInAnyTab`) may do so while another tab has something in hand. It
 * waits for its own all the same (`anySendsInHand`), and the other tab holds
 * the lock again for the next worker to stop. Only a tab of a build that does
 * not ask again may have an upload cut off by that one, which then starts
 * over under the same transaction ID.
 */
export const letOlderWorkerStop = (locks: LockManager | undefined): void => {
  locks?.request(SENDING_LOCK, { steal: true }, () => undefined).catch(() => undefined);
};
