import React from 'react';
import { useMembers } from '../../hooks/useMembers';
import { unwritten } from '../../utils/unwritten';
import * as css from './card.css';

/** Who else in the room has this name, or one that looks the same (`Member.sameName`). */
export function SameName({
  roomId,
  userId,
  name,
  sameName,
}: {
  roomId: string;
  userId: string;
  name: string;
  sameName: string;
}) {
  const others = useMembers(roomId).filter(
    (member) => member.sameName === sameName && member.userId !== userId
  );
  if (others.length === 0) return null;
  return (
    <p className={css.SameName} data-same-name>
      {others.length === 1
        ? unwritten('card.sameName.one', name, others[0].userId)
        : unwritten('card.sameName.more', name, others.length)}
    </p>
  );
}
