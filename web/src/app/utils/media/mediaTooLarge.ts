/**
 * A file too large to be read whole or decoded in the page (see
 * `ASSEMBLE_LIMIT` and `RECEIVED_MAX_PIXELS`), or to be played where the
 * app's memory is short: it can be saved, not previewed.
 */
export class MediaTooLargeError extends Error {
  constructor() {
    super('Too large to preview');
    this.name = 'MediaTooLargeError';
  }
}
