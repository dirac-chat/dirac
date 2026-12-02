import { Box, config, Icon, Icons, Text } from 'folds';
import React from 'react';
import { UserAvatar } from '../../components/user-avatar';
import { memberName, useMembersOf } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { StackedAvatar } from '../../components/stacked-avatar';
import { useOpenUserRoomProfile } from '../../state/hooks/userRoomProfile';
import { getMouseEventCords } from '../../utils/dom';
import * as css from './styles.css';

type MemberGlanceProps = {
  roomId: string;
  /** The users in the call. */
  members: string[];
  speakers: Set<string>;
  max?: number;
};
export function MemberGlance({ roomId, members, speakers, max = 6 }: MemberGlanceProps) {
  const mediaUrl = useMediaUrl();
  const openUserProfile = useOpenUserRoomProfile();

  const visibleMembers = members.slice(0, max);
  const lookup = useMembersOf(roomId, visibleMembers);
  const remainingCount = max && members.length > max ? members.length - max : 0;

  return (
    <Box alignItems="Center">
      {visibleMembers.map((userId) => {
        const member = lookup(userId);
        const name = memberName(member, userId);
        const avatarUrl = mediaUrl(member?.avatarUrl, 96);

        return (
          <StackedAvatar
            key={userId}
            className={speakers.has(userId) ? css.SpeakerAvatarOutline : undefined}
            title={name}
            as="button"
            variant="Background"
            size="200"
            radii="Pill"
            onClick={(evt) =>
              openUserProfile(roomId, undefined, userId, getMouseEventCords(evt.nativeEvent), 'Top')
            }
          >
            <UserAvatar
              userId={userId}
              src={avatarUrl}
              alt={name}
              renderFallback={() => <Icon size="50" src={Icons.User} filled />}
            />
          </StackedAvatar>
        );
      })}
      {remainingCount > 0 && (
        <Text size="L400" style={{ paddingLeft: config.space.S100 }}>
          +{remainingCount}
        </Text>
      )}
    </Box>
  );
}
