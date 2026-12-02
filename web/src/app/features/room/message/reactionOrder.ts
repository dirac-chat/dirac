import { ReactionGroup } from '../../../../backend/protocol.gen';

/**
 * Reactions in the order they are shown: the most given first, and among
 * equal counts the one that came first.
 */
export const byCount = (reactions: ReadonlyArray<ReactionGroup>): ReactionGroup[] =>
  reactions
    .filter((group) => group.senders.length > 0)
    .sort((a, b) => b.senders.length - a.senders.length);
