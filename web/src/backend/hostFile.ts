/**
 * A file the app's host keeps on disk and the page does not hold: a file
 * shared to the Android app, which the share target copied into the app's
 * cache. The page shows it from the address the backend serves the copy at,
 * reads of it only what it asks for, a range at a time, and sending it hands
 * the backend the copy by its ID (`stageFile` in `tauriTransport.ts`). A
 * gallery video of several hundred megabytes therefore never sits in the
 * page's memory, which the Android app could not afford.
 *
 * It is a `File` for everything that takes one (its name, type and size are
 * the copy's), but its bytes are not the `File`'s own: whatever reads them
 * natively, a structured clone or an object URL, would find none. Such
 * places ask {@link hostFileUrl} for its address, or {@link inPage} for a
 * blob that holds its bytes.
 */

/** The most one answer of the backend carries (`MAX_RANGE` in `media.rs`). */
export const HOST_PART = 4 * 1024 * 1024;

export class HostFile extends File {
  /** The ID of the copy, by which the backend takes it. */
  readonly share: string;

  /** Where the backend serves the copy. */
  readonly url: string;

  /** Whether this is the whole copy, not a slice of it. */
  readonly whole: boolean;

  private readonly offset: number;

  private readonly length: number;

  constructor(
    share: string,
    url: string,
    name: string,
    type: string,
    size: number,
    offset = 0,
    whole = true
  ) {
    super([], name, { type });
    this.share = share;
    this.url = url;
    this.length = size;
    this.offset = offset;
    this.whole = whole;
  }

  override get size(): number {
    return this.length;
  }

  override slice(start?: number, end?: number, contentType?: string): Blob {
    const at = (index: number | undefined, fallback: number) => {
      if (index === undefined) return fallback;
      const n = Math.trunc(index);
      return n < 0 ? Math.max(this.length + n, 0) : Math.min(n, this.length);
    };
    const from = at(start, 0);
    const to = Math.max(at(end, this.length), from);
    return new HostFile(
      this.share,
      this.url,
      this.name,
      contentType ?? '',
      to - from,
      this.offset + from,
      this.whole && from === 0 && to === this.length
    );
  }

  private ask(first: number, last: number): Promise<Response> {
    return fetch(this.url, { headers: { Range: `bytes=${first}-${last}` } });
  }

  /** Whether the backend still has the bytes to their end, by the last of them. */
  async isWhole(): Promise<boolean> {
    if (this.length === 0) return true;
    const last = this.offset + this.length - 1;
    const { status } = await this.ask(last, last);
    return status !== 404 && status !== 416;
  }

  /** Reads the bytes from the backend, a range at a time. */
  override async arrayBuffer(): Promise<ArrayBuffer> {
    const bytes = new Uint8Array(this.length);
    let read = 0;
    while (read < this.length) {
      const first = this.offset + read;
      const last = first + Math.min(HOST_PART, this.length - read) - 1;
      // eslint-disable-next-line no-await-in-loop
      const response = await this.ask(first, last);
      if (response.status !== 206) {
        throw new Error(
          response.status === 404
            ? 'the shared file is gone: share it again'
            : `the shared file could not be read (${response.status})`
        );
      }
      // eslint-disable-next-line no-await-in-loop
      const part = new Uint8Array(await response.arrayBuffer());
      if (part.length === 0) throw new Error('the shared file could not be read');
      bytes.set(part.subarray(0, this.length - read), read);
      read += part.length;
    }
    return bytes.buffer;
  }

  /** The same bytes under another media type. */
  retyped(type: string): HostFile {
    return new HostFile(
      this.share,
      this.url,
      this.name,
      type,
      this.length,
      this.offset,
      this.whole
    );
  }

  override async bytes(): Promise<Uint8Array<ArrayBuffer>> {
    return new Uint8Array(await this.arrayBuffer());
  }

  override async text(): Promise<string> {
    return new TextDecoder().decode(await this.arrayBuffer());
  }

  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    let read = 0;
    return new ReadableStream({
      pull: async (controller) => {
        if (read >= this.length) {
          controller.close();
          return;
        }
        const end = Math.min(read + HOST_PART, this.length);
        const part = await this.slice(read, end).arrayBuffer();
        read = end;
        controller.enqueue(new Uint8Array(part));
      },
    });
  }
}

/** Whether `blob` is a file the host keeps, not one the page holds. */
export const isHostFile = (blob: unknown): blob is HostFile => blob instanceof HostFile;

/**
 * The address a file the host keeps loads from, for an `<img>` or a
 * `<video>`; undefined for any other blob, which takes an object URL.
 */
export const hostFileUrl = (blob: Blob): string | undefined =>
  isHostFile(blob) && blob.whole ? blob.url : undefined;

/**
 * A blob that holds the bytes of `blob`, for what reads them natively (a
 * worker, storage): a file the host keeps is read into the page; any other
 * blob is itself.
 */
export const inPage = async (blob: Blob): Promise<Blob> =>
  isHostFile(blob) ? new Blob([await blob.arrayBuffer()], { type: blob.type }) : blob;

/**
 * A file the host keeps under another media type, or any other file rewrapped
 * as `new File([file], ...)` would.
 */
export const withType = (file: File, type: string): File =>
  isHostFile(file) ? file.retyped(type) : new File([file], file.name, { type });
