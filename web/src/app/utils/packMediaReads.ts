const HOUR_MS = 60 * 60 * 1000;

/**
 * How long what was read of an account counts. What its packs came to refer
 * to since was shown on this device since, if at all, and the sweep keeps
 * what was shown in the last week (`SWEEP_MIN_AGE_MS`): a day longer.
 */
export const READ_COUNTS_MS = 6 * 24 * HOUR_MS;

/** When the packs of an account that could not be read are asked for again. */
const RETRY_FIRST_MS = HOUR_MS;
const RETRY_MOST_MS = 24 * HOUR_MS;

type Read = { at: number; media: string[] };
type Failure = { at: number; times: number };
type Reads = Record<string, Read | Failure>;

const KEY = 'dirac.packMediaReads';

const within = (at: number, span: number): boolean => {
  const since = Date.now() - at;
  // Not a time to come either: it is from a clock that was wrong.
  return since >= 0 && since < span;
};

/**
 * What a sweep that is not finished has read so far, account by account, and
 * when an account that could not be read may be asked again: one of them that
 * keeps failing has none of the others read again. Kept over a restart, and
 * the same in every tab, where the browser can store it.
 */
export class PackMediaReads {
  /** For this session, where nothing can be stored. */
  private unstored?: Reads;

  private readonly storage?: () => Storage;

  constructor(storage?: () => Storage) {
    this.storage = storage;
    if (!storage) this.unstored = {};
  }

  private get reads(): Reads {
    if (this.unstored) return this.unstored;
    try {
      const reads: unknown = JSON.parse(this.storage?.().getItem(KEY) ?? '{}');
      return reads && typeof reads === 'object' ? (reads as Reads) : {};
    } catch {
      return {};
    }
  }

  /** What an account's packs refer to, if that was read. */
  of(account: string): readonly string[] | undefined {
    const read = this.reads[account];
    return read && 'media' in read && within(read.at, READ_COUNTS_MS) ? read.media : undefined;
  }

  /** Whether an account that was not read may be asked now. */
  mayAsk(account: string): boolean {
    const last = this.reads[account];
    if (!last || 'media' in last) return true;
    return !within(last.at, Math.min(RETRY_FIRST_MS * 2 ** (last.times - 1), RETRY_MOST_MS));
  }

  read(account: string, media: Iterable<string>): void {
    this.put(account, { at: Date.now(), media: [...media] });
  }

  failed(account: string): void {
    const last = this.reads[account];
    const times = last && 'times' in last ? last.times : 0;
    this.put(account, { at: Date.now(), times: times + 1 });
  }

  /**
   * The sweep is done, or the pictures were all deleted: the next one reads
   * everything anew.
   */
  clear(): void {
    if (this.unstored) this.unstored = {};
    try {
      this.storage?.().removeItem(KEY);
    } catch {
      /* Nothing is stored there. */
    }
  }

  private put(account: string, read: Read | Failure): void {
    const reads = { ...this.reads, [account]: read };
    if (this.unstored) {
      this.unstored = reads;
      return;
    }
    try {
      this.storage?.().setItem(KEY, JSON.stringify(reads));
    } catch {
      this.unstored = reads;
    }
  }
}
