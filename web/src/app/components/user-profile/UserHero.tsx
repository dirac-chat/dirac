import React, { useState } from 'react';
import { Avatar, Box, color, Icon, Icons, Text } from 'folds';
import classNames from 'classnames';
import * as css from './styles.css';
import { UserAvatar } from '../user-avatar';
import colorMXID from '../../../util/colorMXID';
import { getMxIdLocalPart } from '../../utils/matrix';
import { BreakWord, LineClamp3, OwnDirection } from '../../styles/Text.css';
import { UserPresence } from '../../hooks/useUserPresence';
import { AvatarPresence, PresenceBadge } from '../presence';
import { useAvatarMedia } from '../../hooks/useAvatarMedia';
import { AvatarViewer } from '../avatar/AvatarViewer';
import { useNameColor } from '../../hooks/useNameColor';

type UserHeroProps = {
  userId: string;
  avatarUrl?: string;
  presence?: UserPresence;
};
export function UserHero({ userId, avatarUrl, presence }: UserHeroProps) {
  const [viewAvatar, setViewAvatar] = useState(false);
  const preview = useAvatarMedia(avatarUrl, { size: 128, eager: true, owner: userId });

  return (
    <Box direction="Column" className={css.UserHero}>
      <div
        className={css.UserHeroCoverContainer}
        style={{
          backgroundColor: colorMXID(userId),
          filter: avatarUrl ? undefined : 'brightness(50%)',
        }}
      >
        {preview.src && (
          <img
            className={css.UserHeroCover}
            src={preview.src}
            alt=""
            decoding="async"
            draggable="false"
          />
        )}
      </div>
      <div className={css.UserHeroAvatarContainer}>
        <AvatarPresence
          className={css.UserAvatarContainer}
          style={{
            backgroundColor: color.Surface.Container,
            // The avatars' shared square-ish corner (Folds' Avatar radii 400).
            borderRadius: '25%',
          }}
          badge={
            presence && <PresenceBadge presence={presence.presence} status={presence.status} />
          }
        >
          <Avatar
            as={avatarUrl ? 'button' : 'div'}
            onClick={avatarUrl ? () => setViewAvatar(true) : undefined}
            className={css.UserHeroAvatar}
            size="500"
            aria-label={avatarUrl ? userId : undefined}
          >
            <UserAvatar
              className={css.UserHeroAvatarImg}
              userId={userId}
              src={preview.src}
              alt={userId}
              renderFallback={() => <Icon size="500" src={Icons.User} filled />}
            />
          </Avatar>
        </AvatarPresence>
        {viewAvatar && avatarUrl && (
          <AvatarViewer source={avatarUrl} alt={userId} requestClose={() => setViewAvatar(false)} />
        )}
      </div>
    </Box>
  );
}

type UserHeroNameProps = {
  displayName?: string;
  userId: string;
  /** The user's profile picture, which the name may take its color from. */
  avatarUrl?: string;
};
export function UserHeroName({ displayName, userId, avatarUrl }: UserHeroNameProps) {
  const username = getMxIdLocalPart(userId);
  // A profile shows no role: the picture's color, or the text's own.
  const pictureColor = useNameColor(undefined, avatarUrl);

  return (
    <Box grow="Yes" direction="Column" gap="0">
      <Box alignItems="Baseline" gap="200" wrap="Wrap">
        <Text
          size="H4"
          dir="auto"
          className={classNames(BreakWord, LineClamp3, OwnDirection)}
          title={displayName ?? username}
          style={pictureColor ? { color: pictureColor } : undefined}
        >
          {displayName ?? username ?? userId}
        </Text>
      </Box>
      <Box alignItems="Center" gap="100" wrap="Wrap">
        <Text size="T200" className={classNames(BreakWord, LineClamp3)} title={username}>
          @{username}
        </Text>
      </Box>
    </Box>
  );
}
