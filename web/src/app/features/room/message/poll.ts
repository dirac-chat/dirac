import { PollState } from '../../../../backend/protocol.gen';

/** A poll's votes, counted for showing. */
export type PollTally = {
  /** How many people voted, whatever they chose. */
  voters: number;
  /** The answers the account itself chose. */
  mine: Set<string>;
  /** How many chose each answer. */
  counts: Map<string, number>;
  /** The largest count, which marks the winners of a poll that ended. */
  most: number;
};

export const pollTally = (poll: PollState, myUserId: string): PollTally => {
  const everyone = new Set<string>();
  const mine = new Set<string>();
  const counts = new Map<string, number>();
  poll.votes.forEach(({ answerId, voters }) => {
    counts.set(answerId, voters.length);
    voters.forEach((userId) => everyone.add(userId));
    if (voters.includes(myUserId)) mine.add(answerId);
  });
  return {
    voters: everyone.size,
    mine,
    counts,
    most: Math.max(0, ...Array.from(counts.values())),
  };
};

/**
 * The account's choice after a click on an answer. A poll with one choice
 * moves it, and a click on the chosen answer changes nothing. A poll with
 * several choices adds up to as many as it allows, and a click on a chosen
 * answer takes that one back. `undefined` when the click changes nothing.
 */
export const nextSelection = (
  current: ReadonlySet<string>,
  answerId: string,
  maxSelections: number
): string[] | undefined => {
  if (maxSelections <= 1) return current.has(answerId) ? undefined : [answerId];
  if (current.has(answerId)) {
    return Array.from(current).filter((id) => id !== answerId);
  }
  if (current.size >= maxSelections) return undefined;
  return [...Array.from(current), answerId];
};

/**
 * Asks the homeserver for the events that refer to a poll, its votes among
 * them: the first page, or the page a previous one named as the next.
 */
export const pollReferencesRequest = (roomId: string, pollEventId: string, from?: string) => {
  const query: [string, string][] = [['limit', '50']];
  if (from !== undefined) query.push(['from', from]);
  return {
    method: 'GET',
    path: `/_matrix/client/v1/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(
      pollEventId
    )}/m.reference`,
    query,
  };
};

const VOTE_TYPES = new Set([
  'org.matrix.msc3381.poll.response',
  'm.poll.response',
  // A vote in an encrypted room: the homeserver cannot tell what it is.
  'm.room.encrypted',
]);

/** Pages of references read at most; a poll with more counts as voted in. */
export const MAX_REFERENCE_PAGES = 20;

/**
 * Whether the homeserver's events referring to a poll may hold a vote. A
 * timeline holds only the votes it has loaded, so this is what decides
 * whether the poll may still be changed. `fetchPage` gets a page of them,
 * the first or the one after the token given, and the pages are read until
 * a vote or the last page. A page it cannot read, or more pages than
 * `MAX_REFERENCE_PAGES`, counts as votes.
 */
export const mayHaveVotes = async (
  fetchPage: (from?: string) => Promise<unknown>
): Promise<boolean> => {
  const read = async (from: string | undefined, pagesLeft: number): Promise<boolean> => {
    if (pagesLeft <= 0) return true;
    const page = await fetchPage(from);
    if (!page || typeof page !== 'object') return true;
    const { chunk, next_batch: nextBatch } = page as { chunk?: unknown; next_batch?: unknown };
    if (!Array.isArray(chunk)) return true;
    const vote = chunk.some(
      (event) =>
        !event ||
        typeof event !== 'object' ||
        VOTE_TYPES.has(String((event as { type?: unknown }).type))
    );
    if (vote) return true;
    if (typeof nextBatch !== 'string' || nextBatch === '') return false;
    return read(nextBatch, pagesLeft - 1);
  };
  return read(undefined, MAX_REFERENCE_PAGES);
};

/**
 * Why a poll may no longer be changed, if it may not: once it ended, or
 * once someone may have voted.
 */
export const pollEditRefusal = ({
  ended,
  mayHaveVotes: votes,
}: {
  ended: boolean;
  mayHaveVotes: boolean;
}): string | undefined => {
  if (ended) return 'This poll has ended, so it can no longer be changed.';
  if (votes) return 'Someone may have voted in this poll, so it can no longer be changed.';
  return undefined;
};

// The Matrix Rust SDK reads polls in the dialect they were proposed in
// (MSC3381), which is also what other clients write. Votes and the closing
// event are written in the same dialect, or the SDK would not count them.
const POLL = 'org.matrix.msc3381.poll';

type PollEvent = { eventType: string; content: Record<string, unknown> };

/** The event that casts a vote in a poll. No answers takes the vote back. */
export const pollResponse = (pollEventId: string, answers: string[]): PollEvent => ({
  eventType: `${POLL}.response`,
  content: {
    'm.relates_to': { rel_type: 'm.reference', event_id: pollEventId },
    [`${POLL}.response`]: { answers },
  },
});

/** The event that closes a poll, with a line for clients without polls. */
export const pollEnd = (pollEventId: string, question: string): PollEvent => {
  const text = `${question} (poll ended)`;
  return {
    eventType: `${POLL}.end`,
    content: {
      'm.relates_to': { rel_type: 'm.reference', event_id: pollEventId },
      [`${POLL}.end`]: {},
      'org.matrix.msc1767.text': text,
      body: text,
    },
  };
};
