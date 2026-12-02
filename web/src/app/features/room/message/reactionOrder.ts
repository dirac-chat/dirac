import { useMemo, useRef } from 'react';
import { ReactionGroup } from '../../../../backend/protocol.gen';

/**
 * Reactions in the order they are shown: the most given first. Equal counts
 * keep the order they were shown in before, and a reaction not shown before
 * comes after those, in the order the reactions arrived.
 */
export const byCount = (
  reactions: ReadonlyArray<ReactionGroup>,
  shownBefore: ReadonlyArray<string> = []
): ReactionGroup[] => {
  const given = reactions.filter((group) => group.senders.length > 0);
  const place = new Map<string, number>();
  shownBefore.forEach((key, index) => place.set(key, index));
  given.forEach((group, index) => {
    if (!place.has(group.key)) place.set(group.key, shownBefore.length + index);
  });
  const placeOf = (group: ReactionGroup) => place.get(group.key) ?? 0;
  return given.sort((a, b) => b.senders.length - a.senders.length || placeOf(a) - placeOf(b));
};

/** The reactions of one message in the order they are shown, kept across changes. */
export const useReactionOrder = (reactions: ReadonlyArray<ReactionGroup>): ReactionGroup[] => {
  const shown = useRef<string[]>([]);
  return useMemo(() => {
    const ordered = byCount(reactions, shown.current);
    shown.current = ordered.map((group) => group.key);
    return ordered;
  }, [reactions]);
};
