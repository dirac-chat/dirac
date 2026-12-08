import { useEffect } from 'react';
import { useAccount, useSignIn } from '../../backend/hooks';
import { isSignInRetired, onSignInsChanged } from '../state/signIns';

/*
 * The picture each sender of a room had the last time the room's members
 * were known, per sign-in: when a room is opened again, its member list
 * arrives after its timeline, and until it does a timeline event still
 * carries the picture its sender had when they sent it. The last known
 * current picture is shown meanwhile, never an older one that the member
 * list then replaces under the user's eyes. A sign-in's pictures go when it
 * ends, in every tab.
 */

/** Senders remembered; the least recently seen go first. */
export const CURRENT_PORTRAITS_LIMIT = 5000;

/**
 * The mxc of the picture (`null` for a member known to have none), and when
 * the member list last had it so.
 */
type Portrait = { avatarUrl: string | null; seenAt: number };
const portraits = new Map<string, Portrait>();

const ownerKey = (account: string, signIn: string | undefined) =>
  JSON.stringify([account, signIn ?? '']);
const portraitKey = (owner: string, roomId: string, userId: string) =>
  `${owner}\n${roomId}\n${userId}`;

/**
 * The sender's picture when the room's members were last known, if they
 * were since `since` (the event's own time: an event sent later carries a
 * picture at least as new).
 */
export const lastKnownPortrait = (
  owner: string,
  roomId: string,
  userId: string,
  since = 0
): string | null | undefined => {
  const portrait = portraits.get(portraitKey(owner, roomId, userId));
  return portrait && portrait.seenAt >= since ? portrait.avatarUrl : undefined;
};

/** Records the sender's current picture (`undefined`: none) as the member list has it now. */
export const rememberPortrait = (
  owner: string,
  roomId: string,
  userId: string,
  avatarUrl: string | undefined,
  now = Date.now()
): void => {
  // Rows still mounted when their sign-in ended keep nothing of it.
  const [, signIn] = JSON.parse(owner) as [string, string];
  if (isSignInRetired(signIn || undefined)) return;
  const key = portraitKey(owner, roomId, userId);
  portraits.delete(key);
  portraits.set(key, { avatarUrl: avatarUrl ?? null, seenAt: now });
  while (portraits.size > CURRENT_PORTRAITS_LIMIT) {
    const oldest = portraits.keys().next();
    if (oldest.done) break;
    portraits.delete(oldest.value);
  }
};

/** Forgets the pictures a sign-in saw (all of the account's without `signIn`). */
export const forgetPortraits = (account: string, signIn?: string): void => {
  [...portraits.keys()]
    .filter((key) => {
      const [of, by] = JSON.parse(key.slice(0, key.indexOf('\n'))) as [string, string];
      return of === account && (signIn === undefined || by === '' || by === signIn);
    })
    .forEach((key) => portraits.delete(key));
};

onSignInsChanged(({ ended }) =>
  ended.forEach(({ account, signIn }) => forgetPortraits(account, signIn))
);

/**
 * The sender's last known current picture in the room, for this sign-in:
 * `member`'s when the member list has them (and remembered), else the one it
 * had when it last did, unless that was before the event at `ts` was sent;
 * `undefined` when not known.
 */
export const useLastKnownPortrait = (
  roomId: string,
  userId: string | undefined,
  member: { avatarUrl?: string } | undefined,
  ts?: number
): string | null | undefined => {
  const owner = ownerKey(useAccount(), useSignIn());
  const memberAvatar = member?.avatarUrl;
  const known = !!member && userId !== undefined;
  // While it shows the member list's picture, and when it stops (the room is
  // left): the picture was current until then.
  useEffect(() => {
    if (!known) return undefined;
    rememberPortrait(owner, roomId, userId as string, memberAvatar);
    return () => rememberPortrait(owner, roomId, userId as string, memberAvatar);
  }, [known, owner, roomId, userId, memberAvatar]);
  if (member) return member.avatarUrl ?? null;
  return userId === undefined ? undefined : lastKnownPortrait(owner, roomId, userId, ts);
};

export const portraitOwner = ownerKey;
