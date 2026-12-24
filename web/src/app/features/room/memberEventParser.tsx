import React, { ReactNode } from 'react';
import { IconSrc, Icons } from 'folds';
import { EventBody } from '../../../backend/protocol.gen';
import { nameWithId, userIdName } from '../../hooks/useMembers';

export type ParsedMemberEvent = {
  icon: IconSrc;
  body: ReactNode;
};

type MembershipBody = Extract<EventBody, { t: 'membership' }>;
type ProfileBody = Extract<EventBody, { t: 'profile' }>;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

const field = (content: unknown, key: string): string | undefined =>
  content && typeof content === 'object'
    ? text((content as Record<string, unknown>)[key])
    : undefined;

/**
 * Says what a membership change did. `senderName` is who made the change,
 * which is someone else for invites, kicks and bans; `shared` whether the name
 * of whom it was made to does not tell who they are (`Member.nameAmbiguous`).
 */
export const parseMembership = (
  body: MembershipBody,
  senderName: string,
  shared = false
): ParsedMemberEvent => {
  // A leave carries no name of its own; the state it replaced does.
  const called =
    field(body.content, 'displayname') ??
    field(body.prevContent, 'displayname') ??
    userIdName(body.userId);
  const userName = nameWithId(called, body.userId, shared);
  const reason = field(body.content, 'reason');
  const sender = <b>{senderName}</b>;
  const user = <b>{userName}</b>;

  switch (body.change) {
    case 'invited':
      return {
        icon: Icons.ArrowGoRightPlus,
        body: (
          <>
            {sender}
            {' invited '}
            {user} {reason}
          </>
        ),
      };
    case 'knockAccepted':
      return {
        icon: Icons.ArrowGoRightPlus,
        body: (
          <>
            {sender}
            {' accepted '}
            {user}
            {`'s join request `}
            {reason}
          </>
        ),
      };
    case 'knocked':
      return {
        icon: Icons.ArrowGoRightPlus,
        body: (
          <>
            {user}
            {' requested to join the room '}
            {reason}
          </>
        ),
      };
    case 'joined':
    case 'invitationAccepted':
      return {
        icon: Icons.ArrowGoRight,
        body: (
          <>
            {user}
            {' joined the room'}
          </>
        ),
      };
    case 'invitationRejected':
      return {
        icon: Icons.ArrowGoRightCross,
        body: (
          <>
            {user}
            {' rejected the invitation '}
            {reason}
          </>
        ),
      };
    case 'invitationRevoked':
      return {
        icon: Icons.ArrowGoRightCross,
        body: (
          <>
            {sender}
            {' revoked '}
            {user}
            {`'s invitation `}
            {reason}
          </>
        ),
      };
    case 'knockRetracted':
      return {
        icon: Icons.ArrowGoRightCross,
        body: (
          <>
            {user}
            {' withdrew their join request '}
            {reason}
          </>
        ),
      };
    case 'knockDenied':
      return {
        icon: Icons.ArrowGoRightCross,
        body: (
          <>
            {sender}
            {' rejected '}
            {user}
            {`'s join request `}
            {reason}
          </>
        ),
      };
    case 'unbanned':
      return {
        icon: Icons.ArrowGoLeft,
        body: (
          <>
            {sender}
            {' unbanned '}
            {user} {reason}
          </>
        ),
      };
    case 'left':
      return {
        icon: Icons.ArrowGoLeft,
        body: (
          <>
            {user}
            {' left the room '}
            {reason}
          </>
        ),
      };
    case 'kicked':
      return {
        icon: Icons.ArrowGoLeft,
        body: (
          <>
            {sender}
            {' kicked '}
            {user} {reason}
          </>
        ),
      };
    case 'banned':
    case 'kickedAndBanned':
      return {
        icon: Icons.ArrowGoLeft,
        body: (
          <>
            {sender}
            {' banned '}
            {user} {reason}
          </>
        ),
      };
    default:
      return {
        icon: Icons.User,
        body: 'Membership event with no changes',
      };
  }
};

/**
 * Says what a member changed about their own profile. `userName` is what the
 * member is called now, and `shared` whether that does not tell who it is.
 */
export const parseProfileChange = (
  body: ProfileBody,
  userName: string,
  shared = false
): ParsedMemberEvent => {
  const fallback = userName || userIdName(body.userId);

  if (body.displayName) {
    const called = text(body.displayName.old) ?? userIdName(body.userId);
    const previous = nameWithId(called, body.userId, shared);
    const next = text(body.displayName.new);
    return {
      icon: Icons.Mention,
      body: next ? (
        <>
          <b>{previous}</b>
          {' changed display name to '}
          <b>{next}</b>
        </>
      ) : (
        <>
          <b>{previous}</b>
          {' removed their display name '}
        </>
      ),
    };
  }

  return {
    icon: Icons.User,
    body: body.avatarUrl?.new ? (
      <>
        <b>{fallback}</b>
        {' changed their avatar'}
      </>
    ) : (
      <>
        <b>{fallback}</b>
        {' removed their avatar '}
      </>
    ),
  };
};
