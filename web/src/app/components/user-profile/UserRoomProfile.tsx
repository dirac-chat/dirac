import { Box, Button, config, Icon, Icons, Text } from 'folds';
import React, { useLayoutEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useMeantPress } from '../../hooks/useMeantPress';
import { UserHero, UserHeroName } from './UserHero';
import { getMxIdServer } from '../../utils/matrix';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { IgnoredUserAlert, MutualRoomsChip, OptionsChip, ServerChip, ShareChip } from './UserChips';
import { useCloseUserRoomProfile } from '../../state/hooks/userRoomProfile';
import { PowerChip } from './PowerChip';
import { VerifyChip } from './VerifyChip';
import { HistoryShareNotice } from '../invite-user-prompt/HistoryShareNotice';
import { UserInviteAlert, UserBanAlert, UserModeration, UserKickAlert } from './UserModeration';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { useRoomPermissions } from '../../hooks/useRoomPermissions';
import { useMemberPowerCompare } from '../../hooks/useMemberPowerCompare';
import { CreatorChip } from './CreatorChip';
import { getHomeNewChatPath, withSearchParam } from '../../pages/pathUtils';
import { HomeNewChatSearchParams } from '../../pages/paths';
import { useAccount, useCommand } from '../../../backend/hooks';
import { useMember, useMembersKnown } from '../../hooks/useMembers';
import { useAccountDataContent, useRooms } from '../../hooks/useRooms';
import { AccountDataEvent, MDirectContent } from '../../../types/matrix/accountData';
import { StateEvent } from '../../../types/matrix/room';
import { useProfileRoom } from './context';
import { profileBadge, useUserPresence } from '../../hooks/useUserPresence';
import { ProfileChips } from './styles.css';

type MemberEvent = {
  sender?: string;
  origin_server_ts?: number;
  content?: { reason?: string };
};

type Profile = {
  displayname?: string;
  avatar_url?: string;
};

type UserRoomProfileProps = {
  userId: string;
};
/** A user as a room knows them, with what the account may do about them. */
export function UserRoomProfile({ userId }: UserRoomProfileProps) {
  const command = useCommand();
  const myUserId = useAccount();
  const navigate = useNavigate();
  const { navigateRoom } = useRoomNavigate();
  const closeUserRoomProfile = useCloseUserRoomProfile();
  const ignoredUsers = useIgnoredUsers();
  const ignored = ignoredUsers.includes(userId);

  const { roomId, details, powerLevels, creators } = useProfileRoom();
  const rooms = useRooms();
  const directContent = useAccountDataContent<MDirectContent>(AccountDataEvent.Direct);

  const permissions = useRoomPermissions(creators, powerLevels);
  const { hasMorePower } = useMemberPowerCompare(creators, powerLevels);

  const creator = creators.has(userId);

  const canKickUser = permissions.action('kick', myUserId) && hasMorePower(myUserId, userId);
  const canBanUser = permissions.action('ban', myUserId) && hasMorePower(myUserId, userId);
  const canUnban = permissions.action('ban', myUserId);
  const canInvite = permissions.action('invite', myUserId);

  const member = useMember(roomId, userId);
  // Someone the room has never heard of is as good as someone who left. While
  // its members are still being read, that is not known of anybody missing.
  const membersKnown = useMembersKnown(roomId) && !!details?.membersLoaded;
  const known = !!member || membersKnown;
  const membership = member?.membership ?? 'left';

  // Who invited, kicked or banned the user, when and why, is in the event
  // behind the membership. It is read only for the memberships that show it.
  const { data: memberEvent } = useQuery({
    queryKey: [myUserId, 'memberEvent', roomId, userId, membership],
    enabled: !!member && membership !== 'joined',
    queryFn: async () => {
      const [event] = await command('room.getState', {
        roomId,
        type: StateEvent.RoomMember,
        stateKey: userId,
      });
      return (event as MemberEvent | undefined) ?? null;
    },
  });
  const reason = memberEvent?.content?.reason;
  const actor = memberEvent?.sender;
  const ts = memberEvent?.origin_server_ts;

  // A user who is not in the room has a profile on their homeserver only.
  const { data: profile } = useQuery({
    queryKey: [myUserId, 'profile', userId],
    enabled: !member,
    staleTime: 60_000,
    queryFn: async () =>
      (await command('raw.request', {
        method: 'GET',
        path: `/_matrix/client/v3/profile/${encodeURIComponent(userId)}`,
      }).catch(() => null)) as Profile | null,
  });

  const server = getMxIdServer(userId);
  const displayName = member?.displayName ?? profile?.displayname;
  const avatarUrl = member?.avatarUrl ?? profile?.avatar_url;
  const shownPresence = profileBadge(useUserPresence(userId));

  const handleMessage = () => {
    // Resolve the existing DM before closing so we can jump straight into it
    // rather than landing on the create-chat form when a chat already exists.
    const directRooms = directContent?.[userId];
    const existingDm = Array.isArray(directRooms)
      ? directRooms.find((id) => rooms.get(id)?.membership === 'joined')
      : undefined;

    closeUserRoomProfile();

    // Defer navigation a tick past the close. On mobile the profile is a vaul
    // drawer whose useModalHistoryClose pushes a history token on open and pops
    // it (history.back) on unmount; navigating in the same tick races that pop
    // and the back can cancel the navigation. Letting the drawer unmount first
    // lets the token unwind cleanly, then we navigate.
    setTimeout(() => {
      if (existingDm) {
        navigateRoom(existingDm);
        return;
      }
      const directSearchParam: HomeNewChatSearchParams = {
        userId,
      };
      navigate(withSearchParam(getHomeNewChatPath(), directSearchParam));
    }, 100);
  };

  // The buttons below stand elsewhere, or are others, once any of this changes.
  const offered = JSON.stringify([
    membership,
    known && canInvite,
    canKickUser,
    known && canBanUser,
    canUnban,
    !!actor,
  ]);
  const onlyMeant = useMeantPress(offered);
  const frameRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // The button that had the focus went with what it did.
    if (document.activeElement === document.body) frameRef.current?.focus({ preventScroll: true });
  }, [offered]);

  return (
    <Box
      ref={frameRef}
      direction="Column"
      data-testid="user-profile"
      role="dialog"
      aria-label={displayName ?? userId}
      tabIndex={-1}
      style={{ outline: 'none' }}
      onClickCapture={onlyMeant}
    >
      <UserHero userId={userId} avatarUrl={avatarUrl} presence={shownPresence} />
      <Box direction="Column" gap="500" style={{ padding: config.space.S400 }}>
        <Box direction="Column" gap="400">
          <Box gap="400" alignItems="Start">
            <UserHeroName displayName={displayName} userId={userId} avatarUrl={avatarUrl} />
            {userId !== myUserId && (
              <Box shrink="No">
                <Button
                  size="300"
                  variant="Primary"
                  fill="Solid"
                  radii="300"
                  before={<Icon size="50" src={Icons.Message} filled />}
                  onClick={handleMessage}
                >
                  <Text size="B300">Message</Text>
                </Button>
              </Box>
            )}
          </Box>
          <Box className={ProfileChips} alignItems="Center" gap="200" wrap="Wrap">
            {server && <ServerChip server={server} />}
            <ShareChip userId={userId} />
            {creator ? <CreatorChip /> : <PowerChip userId={userId} />}
            {userId !== myUserId && <VerifyChip userId={userId} />}
            {userId !== myUserId && <MutualRoomsChip userId={userId} />}
            {userId !== myUserId && <OptionsChip userId={userId} />}
          </Box>
        </Box>
        {ignored && <IgnoredUserAlert />}
        {member && membership === 'banned' && (
          <UserBanAlert
            userId={userId}
            reason={reason}
            canUnban={canUnban}
            bannedBy={actor}
            ts={ts}
          />
        )}
        {member && membership === 'left' && actor && actor !== userId && (
          <UserKickAlert reason={reason} kickedBy={actor} ts={ts} />
        )}
        {member && membership === 'invited' && (
          <UserInviteAlert
            userId={userId}
            reason={reason}
            canKick={canKickUser}
            invitedBy={actor}
            ts={ts}
          />
        )}
        {userId !== myUserId && (
          <UserModeration
            userId={userId}
            canInvite={known && canInvite && membership === 'left'}
            canKick={canKickUser && membership === 'joined'}
            canBan={known && canBanUser && membership !== 'banned'}
          />
        )}
        {/* For whoever sent the invite, whatever their moderation rights. */}
        {userId !== myUserId && <HistoryShareNotice roomId={roomId} userId={userId} />}
      </Box>
    </Box>
  );
}
