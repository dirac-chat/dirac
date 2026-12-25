import type { RawRequestParams } from '../../../backend/protocol.gen';
import { ListedRoom, readListedRoom } from './listing';

/** The addresses a summary has had: the standard's, then those older homeservers know. */
const PATHS: Array<(address: string) => string> = [
  (address) => `/_matrix/client/v1/room_summary/${address}`,
  (address) => `/_matrix/client/unstable/im.nheko.summary/summary/${address}`,
  (address) => `/_matrix/client/unstable/im.nheko.summary/rooms/${address}/summary`,
];

/** How long further summaries wait for the first one to find the way. */
const FIND_WAIT_MS = 3000;

const errcodeOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'errcode' in error ? error.errcode : undefined;

type Request = (params: RawRequestParams) => Promise<unknown>;

/**
 * Reads summaries of rooms from one homeserver, and remembers which of the
 * addresses it knows: many rooms asked for at once wait for the first to
 * find that out, instead of each trying them all.
 */
export class SummaryReader {
  private known: number | undefined;

  private refusal: unknown;

  private finding: Promise<void> | undefined;

  async read(request: Request, address: string, via: readonly string[]): Promise<ListedRoom> {
    if (this.known === undefined && this.finding) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FIND_WAIT_MS);
      });
      await Promise.race([this.finding, waited]);
      clearTimeout(timer);
    }
    const reading = this.tryPaths(request, address, via, this.known ?? 0);
    if (this.known === undefined && !this.finding) {
      const over = () => {
        this.finding = undefined;
      };
      this.finding = reading.then(over, over);
    }
    return reading;
  }

  private async tryPaths(
    request: Request,
    address: string,
    via: readonly string[],
    at: number
  ): Promise<ListedRoom> {
    if (at === PATHS.length) {
      this.known = at;
      throw this.refusal;
    }
    try {
      const answer = await request({
        method: 'GET',
        path: PATHS[at](encodeURIComponent(address)),
        query: via.map((server): [string, string] => ['via', server]),
      });
      this.known = at;
      const room = readListedRoom(answer);
      if (!room) throw new Error('The homeserver didn’t return details for this room.');
      return room;
    } catch (error) {
      const errcode = errcodeOf(error);
      if (errcode === 'M_UNRECOGNIZED') {
        this.refusal = error;
        return this.tryPaths(request, address, via, at + 1);
      }
      // A word about the room itself: the homeserver knows the way.
      if (errcode === 'M_NOT_FOUND' || errcode === 'M_FORBIDDEN') this.known = at;
      throw error;
    }
  }
}

const readers = new Map<string, SummaryReader>();

/** The reader of one sign-in, kept until the app closes. */
export const summaryReaderOf = (signIn: string): SummaryReader => {
  const reader = readers.get(signIn) ?? new SummaryReader();
  readers.set(signIn, reader);
  return reader;
};
