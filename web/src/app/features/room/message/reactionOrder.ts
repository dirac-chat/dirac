import { ReactionGroup } from '../../../../backend/protocol.gen';

/**
 * The reactions of a message that are shown, in the backend's order: the
 * most given first, and equal counts in the order they reached that count,
 * the same in the message and in the list of reactions, and after a reload.
 */
export const shownReactions = (reactions: ReadonlyArray<ReactionGroup>): ReactionGroup[] =>
  reactions.filter((group) => group.senders.length > 0);
