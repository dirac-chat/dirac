import React from 'react';
import { useMembers } from '../../hooks/useMembers';
import * as css from './card.css';

/** Who else in the room has this name, or one that looks the same (`Member.sameName`). */
export function SameName({
  roomId,
  userId,
  sameName,
}: {
  roomId: string;
  userId: string;
  sameName: string;
}) {
  const others = useMembers(roomId).filter(
    (member) => member.sameName === sameName && member.userId !== userId
  );
  if (others.length === 0) return null;
  return (
    <p className={css.SameName} data-same-name>
      {others.length === 1
        ? 'Another account has a similar name. Check the user ID above.'
        : `${others.length} other accounts have similar names. Check the user ID above.`}
    </p>
  );
}
