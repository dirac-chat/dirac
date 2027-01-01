import type { TimelineItem } from '../../../../backend/protocol.gen';
import { eventIn } from './eventIn';

/**
 * How long the messages of a thread may come after the answer that nothing is
 * older, while its first message is not among them.
 */
export const LAST_REPLIES_MS = 3000;

type Search = {
  items: ReadonlyArray<TimelineItem>;
  /** The message that is looked for, and the one the thread starts with. */
  targetId: string;
  rootId: string;
  /** There is nothing older than what was sent for. */
  atStart: boolean;
  /** Older messages are on their way. */
  isLoading: boolean;
};

/**
 * What to do next as a message is looked for further and further back in a
 * thread: `found`, `loadOlder`, `wait` for what was asked for, or, as the thread
 * does not hold it, `leave` after so many milliseconds without another message.
 */
export const nextInSearch = ({
  items,
  targetId,
  rootId,
  atStart,
  isLoading,
}: Search): 'found' | 'loadOlder' | 'wait' | { leaveIn: number } => {
  if (eventIn(items, targetId)) return 'found';
  // The answer can come before its messages; with the first one all are here.
  if (atStart) return { leaveIn: eventIn(items, rootId) ? 0 : LAST_REPLIES_MS };
  return isLoading ? 'wait' : 'loadOlder';
};
