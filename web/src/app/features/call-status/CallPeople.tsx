import React, { useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Avatar,
  Box,
  Chip,
  Icon,
  Icons,
  Menu,
  MenuItem,
  RectCords,
  Scroll,
  Text,
  config,
  toRem,
} from 'folds';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { PopOut } from '../../components/popout';
import { StackedAvatar } from '../../components/stacked-avatar';
import { UserAvatar } from '../../components/user-avatar';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { memberName, useMembersOf } from '../../hooks/useMembers';
import { useOpenPersonCard } from '../../state/personCard';
import { stopPropagation } from '../../utils/keyboard';
import type { CallEntry } from './entries';
import * as css from './styles.css';

type PeopleProps = {
  roomId: string;
  entries: CallEntry[];
};

/** Each device in the call as a row that opens the person's profile. */
function PeopleList({ roomId, entries, close }: PeopleProps & { close: () => void }) {
  const lookup = useMembersOf(
    roomId,
    entries.map(({ userId }) => userId)
  );
  const mediaUrl = useMediaUrl();
  const openPersonCard = useOpenPersonCard();
  return (
    <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
      {entries.map(({ key, userId }) => {
        const member = lookup(userId);
        const name = memberName(member, userId);
        return (
          <MenuItem
            key={key}
            type="button"
            size="300"
            radii="300"
            before={
              <Avatar size="200" radii="400">
                <UserAvatar
                  userId={userId}
                  src={mediaUrl(member?.avatarUrl, 48)}
                  alt=""
                  renderFallback={() => <Icon size="50" src={Icons.User} filled />}
                />
              </Avatar>
            }
            onClick={(evt: React.MouseEvent<HTMLButtonElement>) => {
              const beside = evt.currentTarget.getBoundingClientRect();
              close();
              openPersonCard(roomId, userId, beside);
            }}
          >
            <Text as="span" size="T300" truncate>
              {name}
            </Text>
          </MenuItem>
        );
      })}
    </Box>
  );
}

/** How many devices are in the call; a press lists them. */
export function LiveCount({ roomId, entries }: PeopleProps) {
  const [anchor, setAnchor] = useState<RectCords>();
  const close = () => setAnchor(undefined);
  return (
    <PopOut
      anchor={anchor}
      position="Top"
      align="Start"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
            isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu style={{ display: 'flex', width: toRem(240), maxHeight: 'min(60vh, 25rem)' }}>
            <Scroll size="300" hideTrack visibility="Hover">
              <PeopleList roomId={roomId} entries={entries} close={close} />
            </Scroll>
          </Menu>
        </FocusTrap>
      }
    >
      <Chip
        as="button"
        type="button"
        variant="Background"
        radii="Pill"
        aria-pressed={anchor !== undefined}
        disabled={entries.length === 0}
        onClick={(evt: React.MouseEvent<HTMLButtonElement>) =>
          setAnchor(evt.currentTarget.getBoundingClientRect())
        }
      >
        <Text as="span" size="L400" className={css.LiveChipText}>
          {entries.length} Live
        </Text>
      </Chip>
    </PopOut>
  );
}

const PICTURES = 6;

/** The first few in the call, with a ring around who speaks. */
export function PeoplePictures({
  roomId,
  entries,
  speaking,
}: PeopleProps & { speaking: ReadonlySet<string> }) {
  const shown = entries.slice(0, PICTURES);
  const lookup = useMembersOf(
    roomId,
    shown.map(({ userId }) => userId)
  );
  const mediaUrl = useMediaUrl();
  const more = entries.length - shown.length;
  return (
    <Box shrink="No" alignItems="Center" gap="100">
      <Box shrink="No" alignItems="Center">
        {shown.map(({ key, userId }) => {
          const member = lookup(userId);
          const name = memberName(member, userId);
          const speaks = speaking.has(key);
          return (
            <StackedAvatar
              key={key}
              size="200"
              variant="Background"
              radii="Pill"
              title={name}
              className={speaks ? css.SpeakerAvatarOutline : undefined}
              // The ring lies over the picture beside it.
              style={speaks ? { zIndex: 1 } : undefined}
            >
              <UserAvatar
                userId={userId}
                src={mediaUrl(member?.avatarUrl, 48)}
                alt={name}
                renderFallback={() => <Icon size="50" src={Icons.User} filled />}
              />
            </StackedAvatar>
          );
        })}
      </Box>
      {more > 0 && (
        <Text as="span" size="L400">
          +{more}
        </Text>
      )}
    </Box>
  );
}
