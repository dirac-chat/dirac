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

export const pollTally = (poll: PollState): PollTally => {
  const counts = new Map<string, number>();
  poll.votes.forEach(({ answerId, count }) => counts.set(answerId, count));
  return {
    voters: poll.voterCount,
    mine: new Set(poll.ownAnswers),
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

/** Whether a choice of answers is the one the account made before. */
export const sameAnswers = (answers: readonly string[], chosen: ReadonlySet<string>): boolean =>
  answers.length === chosen.size && answers.every((id) => chosen.has(id));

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
