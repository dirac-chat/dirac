import React, { memo } from 'react';
import { Avatar, Badge, Icon, Icons, MenuItem, config } from 'folds';
import type { Member } from '../../../../backend/protocol.gen';
import { WithPresence } from '../../../components/presence-dot';
import { TypingIndicator } from '../../../components/typing-indicator';
import { UserAvatar } from '../../../components/user-avatar';
import { NameOverId } from '../../../components/user-id';
import { memberName, memberNameWithId } from '../../../hooks/useMembers';
import { Presence, usePresenceLabel } from '../../../hooks/useUserPresence';
import * as css from '../MembersDrawer.css';

type MemberRowProps = {
  member: Member;
  presence: Presence | undefined;
  typing: boolean;
  /** Their card is open. */
  opened: boolean;
  onPress: (userId: string, row: HTMLElement) => void;
};

/** One member: a button named after them (and their user ID, where others share the name), with what else is known as its description. */
export const MemberRow = memo(({ member, presence, typing, opened, onPress }: MemberRowProps) => {
  const { userId, avatarUrl, nameAmbiguous } = member;
  const name = memberName(member, userId);
  const words = usePresenceLabel();
  const offline = presence === Presence.Offline;
  const told = [presence && words[presence], typing && 'Typing'].filter(Boolean).join(', ');

  return (
    <MenuItem
      className={css.Person}
      style={{ padding: `0 ${config.space.S200}` }}
      variant="Background"
      radii="400"
      aria-label={memberNameWithId(member, userId)}
      aria-description={told || undefined}
      aria-pressed={opened}
      data-user-id={userId}
      data-offline={offline || undefined}
      onClick={(evt) => onPress(userId, evt.currentTarget)}
      before={
        <span className={css.Picture} aria-hidden>
          <WithPresence presence={offline ? undefined : presence} size="Small" behind="Background">
            <Avatar size="200">
              <UserAvatar
                userId={userId}
                src={avatarUrl}
                alt={name}
                renderFallback={() => <Icon size="50" src={Icons.User} filled />}
              />
            </Avatar>
          </WithPresence>
        </span>
      }
      after={
        typing && (
          <Badge size="300" variant="Secondary" fill="Soft" radii="Pill" outlined aria-hidden>
            <TypingIndicator size="300" />
          </Badge>
        )
      }
    >
      <NameOverId name={name} userId={userId} shared={nameAmbiguous} />
    </MenuItem>
  );
});
MemberRow.displayName = 'MemberRow';
