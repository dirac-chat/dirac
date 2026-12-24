import { Box, config, Icon, Icons, Text } from 'folds';
import React from 'react';
import { UserAvatar } from '../../components/user-avatar';
import { memberName, memberNameWithId, useMembersOf } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { StackedAvatar } from '../../components/stacked-avatar';
import { useOpenPersonCard } from '../../state/personCard';
import { getMouseEventCords } from '../../utils/dom';
import * as css from './styles.css';
import { type CallEntry, speakingKeys } from './entries';

type MemberGlanceProps = {
  roomId: string;
  /** The memberships in the call: a user on two devices is in it twice. */
  members: CallEntry[];
  /** The users Element Call shows as speaking. */
  speakers: Set<string>;
  max?: number;
};
export function MemberGlance({ roomId, members, speakers, max = 6 }: MemberGlanceProps) {
  const mediaUrl = useMediaUrl();
  const openPersonCard = useOpenPersonCard();

  const visibleMembers = members.slice(0, max);
  const lookup = useMembersOf(
    roomId,
    visibleMembers.map((entry) => entry.userId)
  );
  const remainingCount = max && members.length > max ? members.length - max : 0;
  const speaking = speakingKeys(members, speakers);

  return (
    <Box alignItems="Center">
      {visibleMembers.map(({ key, userId }) => {
        const member = lookup(userId);
        const name = memberName(member, userId);
        const avatarUrl = mediaUrl(member?.avatarUrl, 96);

        return (
          <StackedAvatar
            key={key}
            className={speaking.has(key) ? css.SpeakerAvatarOutline : undefined}
            title={memberNameWithId(member, userId)}
            as="button"
            variant="Background"
            size="200"
            radii="Pill"
            onClick={(evt) =>
              openPersonCard(roomId, userId, getMouseEventCords(evt.nativeEvent), 'Top')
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
