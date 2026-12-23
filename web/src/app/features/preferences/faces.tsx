import React from 'react';
import { Avatar, AvatarFallback, AvatarImage, Text, toRem } from 'folds';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { useAccount } from '../../../backend/hooks';
import { RoomAvatar } from '../../components/room-avatar';
import { UserAvatar } from '../../components/user-avatar';
import { AccountPicture } from '../../pages/client/sidebar/AccountRail';
import { nameInitials } from '../../utils/common';
import { As } from './As';

/** A picture in the shape the settings use, at `size` CSS px. */
export function Face({
  size = 36,
  round = 8,
  children,
}: {
  size?: number;
  round?: number;
  children: React.ReactNode;
}) {
  return (
    <Avatar
      aria-hidden
      style={{ width: toRem(size), height: toRem(size), borderRadius: toRem(round), flexShrink: 0 }}
    >
      {children}
    </Avatar>
  );
}

/** An account's picture, loaded through that account. */
export function AccountFace({
  who,
  size,
  round,
}: {
  who: AccountSummary;
  size?: number;
  round?: number;
}) {
  const own = useAccount() === who.account;
  return (
    <Face size={size} round={round}>
      <As who={who}>
        <AccountPicture summary={who} own={own} />
      </As>
    </Face>
  );
}

/** Someone's picture, or the first letters of their name. */
export function PersonFace({
  id,
  name,
  picture,
  size,
  round,
}: {
  id: string;
  name: string;
  /** Its `mxc:` address. */
  picture?: string;
  size?: number;
  round?: number;
}) {
  return (
    <Face size={size} round={round}>
      <UserAvatar
        userId={id}
        src={picture}
        alt=""
        renderFallback={() => <Text size="T200">{nameInitials(name)}</Text>}
      />
    </Face>
  );
}

/** A room's or a space's picture, or the first letters of its name. */
export function RoomFace({
  id,
  name,
  picture,
  size = 32,
  round,
}: {
  id: string;
  name: string;
  picture?: string;
  size?: number;
  round?: number;
}) {
  return (
    <Face size={size} round={round}>
      <RoomAvatar
        roomId={id}
        src={picture}
        alt=""
        renderFallback={() => <Text size="T200">{nameInitials(name)}</Text>}
      />
    </Face>
  );
}

/** A picture of someone invented, for examples. */
export function DrawnFace({ src, name, size }: { src?: string; name: string; size?: number }) {
  return (
    <Face size={size}>
      {src ? (
        <AvatarImage src={src} alt="" draggable={false} style={{ borderRadius: 'inherit' }} />
      ) : (
        <AvatarFallback style={{ borderRadius: 'inherit' }}>
          <Text as="span" size="T200">
            {nameInitials(name)}
          </Text>
        </AvatarFallback>
      )}
    </Face>
  );
}
