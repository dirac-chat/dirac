/**
 * The tabs of a worker (`worker.ts`), each counted once.
 *
 * A tab holds a lock for as long as it lives, and names it as it attaches:
 * getting that lock means the tab is gone. A tab may also attach again, on
 * another port, to a worker it took for gone that was only slow
 * (`WebTransport.replace`): its older port then counts no more, or the worker
 * would take one tab for two, and that tab would not ask its user to stay
 * while the session is renewed.
 */
export class WorkerTabs {
  private readonly left = new Map<string, () => void>();

  private readonly locks: LockManager | undefined;

  constructor(locks: LockManager | undefined) {
    this.locks = locks;
  }

  /** `leave` is called once: when the tab is gone, or attached again. */
  attach(lock: string, leave: () => void): void {
    this.left.get(lock)?.();
    let here = true;
    const leaveOnce = () => {
      if (!here) return;
      here = false;
      leave();
    };
    this.left.set(lock, leaveOnce);
    this.locks?.request(lock, () => {
      if (this.left.get(lock) === leaveOnce) this.left.delete(lock);
      leaveOnce();
    });
  }
}
