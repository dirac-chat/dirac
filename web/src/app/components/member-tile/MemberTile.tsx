import React, { ReactNode } from 'react';
import { as, Avatar, Box, Icon, Icons, Text } from 'folds';
import { MatrixClient, Room, RoomMember } from 'matrix-js-sdk';
import classNames from 'classnames';
import { getMemberDisplayName } from '../../utils/room';
import { getMxIdLocalPart } from '../../utils/matrix';
import { UserAvatar } from '../user-avatar';
import { AvatarPresence, PresenceBadge } from '../presence';
import { Presence } from '../../hooks/useUserPresence';
import * as css from './style.css';

const getName = (room: Room, member: RoomMember) =>
  getMemberDisplayName(room, member.userId) ?? getMxIdLocalPart(member.userId) ?? member.userId;

type MemberTileProps = {
  mx: MatrixClient;
  room: Room;
  member: RoomMember;
  useAuthentication: boolean;
  after?: ReactNode;
};
export const MemberTile = as<'button', MemberTileProps>(
  (
    { as: AsMemberTile = 'button', mx, room, member, useAuthentication, after, className, ...props },
    ref
  ) => {
    const name = getName(room, member);
    const username = getMxIdLocalPart(member.userId);

    const avatarMxcUrl = member.getMxcAvatarUrl();
    const avatarUrl = avatarMxcUrl
      ? mx.mxcUrlToHttp(avatarMxcUrl, 100, 100, 'crop', undefined, false, useAuthentication)
      : undefined;
    const presence = mx.getUser(member.userId)?.presence as Presence | undefined;
    const isOffline = !presence || presence === Presence.Offline;
    const showPresence = presence && presence !== Presence.Offline;

    return (
      <AsMemberTile
        className={classNames(css.MemberTile, isOffline && css.MemberTileMuted, className)}
        {...props}
        ref={ref}
      >
        <AvatarPresence
          variant="Surface"
          badge={
            showPresence ? <PresenceBadge presence={presence} size="200" status={undefined} /> : null
          }
        >
          <Avatar size="300" radii="400">
            <UserAvatar
              userId={member.userId}
              src={avatarUrl ?? undefined}
              alt={name}
              renderFallback={() => <Icon size="300" src={Icons.User} filled />}
            />
          </Avatar>
        </AvatarPresence>
        <Box grow="Yes" as="span" direction="Column">
          <Text as="span" size="T300" truncate>
            <b>{name}</b>
          </Text>
          <Box alignItems="Center" justifyContent="SpaceBetween" gap="100">
            <Text as="span" size="T200" priority="300" truncate>
              {username}
            </Text>
          </Box>
        </Box>
        {after}
      </AsMemberTile>
    );
  }
);
