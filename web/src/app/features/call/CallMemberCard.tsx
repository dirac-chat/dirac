import React, { useState } from 'react';
import { Avatar, Box, Icon, Icons, Text } from 'folds';
import { useOpenUserRoomProfile } from '../../state/hooks/userRoomProfile';
import { SequenceCard } from '../../components/sequence-card';
import { UserAvatar } from '../../components/user-avatar';
import { getMouseEventCords } from '../../utils/dom';
import { memberName, useMember } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';
import type { CallMember } from '../../../backend/protocol.gen';
import * as css from './styles.css';

type CallMemberCardProps = {
  roomId: string;
  userId: string;
  /** Whether this membership is for a voice call. */
  audioOnly?: boolean;
};
export function CallMemberCard({ roomId, userId, audioOnly }: CallMemberCardProps) {
  const mediaUrl = useMediaUrl();
  const member = useMember(roomId, userId);
  const openUserProfile = useOpenUserRoomProfile();

  const name = memberName(member, userId);
  const avatarUrl = mediaUrl(member?.avatarUrl, 96);

  return (
    <SequenceCard
      as="button"
      className={css.CallMemberCard}
      variant="SurfaceVariant"
      radii="500"
      data-call-member={userId}
      onClick={(evt: any) =>
        openUserProfile(roomId, undefined, userId, getMouseEventCords(evt.nativeEvent), 'Right')
      }
    >
      <Box grow="Yes" gap="300" alignItems="Center">
        <Avatar size="200" radii="400">
          <UserAvatar
            userId={userId}
            src={avatarUrl}
            alt={name}
            renderFallback={() => <Icon size="50" src={Icons.User} filled />}
          />
        </Avatar>
        <Box grow="Yes">
          <Text size="L400" truncate>
            {name}
          </Text>
        </Box>
        {audioOnly && <Icon src={Icons.VideoCameraMute} size="100" />}
      </Box>
    </SequenceCard>
  );
}

export function CallMemberRenderer({
  roomId,
  members,
  max = 4,
}: {
  roomId: string;
  /** Each device in the call: a user in it from two devices has two cards. */
  members: CallMember[];
  max?: number;
}) {
  const [viewMore, setViewMore] = useState(false);

  const truncatedMembers = viewMore ? members : members.slice(0, 4);
  const remaining = members.length - truncatedMembers.length;

  return (
    <>
      {truncatedMembers.map((member) => (
        <CallMemberCard
          key={`${member.userId}|${member.deviceId}`}
          roomId={roomId}
          userId={member.userId}
          audioOnly={member.audioOnly}
        />
      ))}
      {members.length > max && (
        <SequenceCard
          as="button"
          className={css.CallMemberCard}
          variant="SurfaceVariant"
          radii="500"
          onClick={() => setViewMore(!viewMore)}
        >
          <Box grow="Yes" gap="300" alignItems="Center">
            {viewMore ? (
              <Text size="L400" truncate>
                Collapse
              </Text>
            ) : (
              <Text size="L400" truncate>
                {remaining === 1 ? `+${remaining} Other` : `+${remaining} Others`}
              </Text>
            )}
          </Box>
          <Icon src={viewMore ? Icons.ChevronTop : Icons.ChevronBottom} size="100" />
        </SequenceCard>
      )}
    </>
  );
}
