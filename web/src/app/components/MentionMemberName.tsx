import { ReactNode } from 'react';
import { useMember } from '../hooks/useMembers';
import { nameApart } from './nameApart';

type MentionMemberNameProps = {
  roomId: string;
  userId: string;
  /** What shows while the room's member list does not know the user. */
  fallback: string;
};

/**
 * The name in a mention pill. It follows the member, so a pill drawn before
 * the room's member list arrived (or before a name change) shows the name
 * once it is known; a name already known shows at once.
 */
export function MentionMemberName({ roomId, userId, fallback }: MentionMemberNameProps): ReactNode {
  const member = useMember(roomId, userId);
  return nameApart(member?.displayName || fallback);
}
