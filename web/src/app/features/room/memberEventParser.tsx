import React, { ReactNode } from 'react';
import { IconSrc, Icons } from 'folds';
import type { Change, EventBody } from '../../../backend/protocol.gen';
import { nameWithId, userIdName } from '../../hooks/useMembers';

type MembershipBody = Extract<EventBody, { t: 'membership' }>;
type ProfileBody = Extract<EventBody, { t: 'profile' }>;

/** What a line about a member says, and the icon before it. */
type MemberLine = { icon: IconSrc; body: ReactNode };

/** A field of an event that anybody can have written: its text, if there is any. */
const textIn = (content: unknown, field: string): string | undefined => {
  if (!content || typeof content !== 'object') return undefined;
  const value = (content as Record<string, unknown>)[field];
  return typeof value === 'string' && value ? value : undefined;
};

/** The sentence of a change: `who` sent it, `whom` it happened to, both set apart from the words. */
type Sentence = {
  icon: IconSrc;
  says: (who: ReactNode, whom: ReactNode) => ReactNode;
  /** The reason that came with it is not told. */
  withoutReason?: boolean;
};

const joined: Sentence = {
  icon: Icons.ArrowGoRight,
  says: (_who, whom) => <>{whom} joined the room</>,
  withoutReason: true,
};

const banned: Sentence = {
  icon: Icons.ArrowGoLeft,
  says: (who, whom) => (
    <>
      {who} banned {whom}
    </>
  ),
};

const SENTENCES = new Map<string, Sentence>([
  [
    'invited',
    {
      icon: Icons.ArrowGoRightPlus,
      says: (who, whom) => (
        <>
          {who} invited {whom}
        </>
      ),
    },
  ],
  [
    'knockAccepted',
    {
      icon: Icons.ArrowGoRightPlus,
      says: (who, whom) => (
        <>
          {who} accepted {whom}&apos;s join request
        </>
      ),
    },
  ],
  [
    'knocked',
    {
      icon: Icons.ArrowGoRightPlus,
      says: (_who, whom) => <>{whom} requested to join the room</>,
    },
  ],
  ['joined', joined],
  ['invitationAccepted', joined],
  [
    'invitationRejected',
    {
      icon: Icons.ArrowGoRightCross,
      says: (_who, whom) => <>{whom} rejected the invitation</>,
    },
  ],
  [
    'invitationRevoked',
    {
      icon: Icons.ArrowGoRightCross,
      says: (who, whom) => (
        <>
          {who} revoked {whom}&apos;s invitation
        </>
      ),
    },
  ],
  [
    'knockRetracted',
    {
      icon: Icons.ArrowGoRightCross,
      says: (_who, whom) => <>{whom} withdrew their join request</>,
    },
  ],
  [
    'knockDenied',
    {
      icon: Icons.ArrowGoRightCross,
      says: (who, whom) => (
        <>
          {who} rejected {whom}&apos;s join request
        </>
      ),
    },
  ],
  [
    'unbanned',
    {
      icon: Icons.ArrowGoLeft,
      says: (who, whom) => (
        <>
          {who} unbanned {whom}
        </>
      ),
    },
  ],
  ['left', { icon: Icons.ArrowGoLeft, says: (_who, whom) => <>{whom} left the room</> }],
  [
    'kicked',
    {
      icon: Icons.ArrowGoLeft,
      says: (who, whom) => (
        <>
          {who} kicked {whom}
        </>
      ),
    },
  ],
  ['banned', banned],
  ['kickedAndBanned', banned],
]);

/** Someone came, went, was asked or sent away. `shared`: their name needs the user ID beside it. */
export const parseMembership = (
  body: MembershipBody,
  senderName: string,
  shared = false
): MemberLine => {
  const sentence = SENTENCES.get(body.change);
  if (!sentence) return { icon: Icons.User, body: 'Membership event with no changes' };

  const name =
    textIn(body.content, 'displayname') ??
    textIn(body.prevContent, 'displayname') ??
    userIdName(body.userId);
  const reason = sentence.withoutReason ? undefined : textIn(body.content, 'reason');
  return {
    icon: sentence.icon,
    body: (
      <>
        {sentence.says(<b>{senderName}</b>, <b>{nameWithId(name, body.userId, shared)}</b>)}
        {reason && ` ${reason}`}
      </>
    ),
  };
};

const newOf = (change: Change): string | undefined => textIn(change, 'new');

/** Someone changed their name or picture; of both, the name is told. */
export const parseProfileChange = (
  body: ProfileBody,
  userName: string,
  shared = false
): MemberLine => {
  if (body.displayName) {
    const before = textIn(body.displayName, 'old') ?? userIdName(body.userId);
    const old = <b>{nameWithId(before, body.userId, shared)}</b>;
    const now = newOf(body.displayName);
    return {
      icon: Icons.Mention,
      body: now ? (
        <>
          {old} changed display name to <b>{now}</b>
        </>
      ) : (
        <>{old} removed their display name</>
      ),
    };
  }
  const removed = !(body.avatarUrl && newOf(body.avatarUrl));
  return {
    icon: Icons.User,
    body: (
      <>
        <b>{userName}</b> {removed ? 'removed their avatar' : 'changed their avatar'}
      </>
    ),
  };
};
