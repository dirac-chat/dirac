import React, { MouseEventHandler, useRef, useState } from 'react';
import {
  Avatar,
  Badge,
  Box,
  Chip,
  config,
  Icon,
  Icons,
  Menu,
  MenuItem,
  RectCords,
  Scroll,
  Text,
  toRem,
} from 'folds';
import { FocusTrap } from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import * as css from './styles.css';
import { stopPropagation } from '../../utils/keyboard';
import { memberName, useMembersOf } from '../../hooks/useMembers';
import type { CallEntry } from './entries';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { UserAvatar } from '../../components/user-avatar';
import { IdBeside } from '../../components/user-id';
import { useOpenPersonCard } from '../../state/personCard';
import { getMouseEventCords } from '../../utils/dom';
import { PopOut } from '../../components/popout';

type LiveChipProps = {
  roomId: string;
  /** The memberships in the call: a user on two devices is in it twice. */
  members: CallEntry[];
  count: number;
};
export function LiveChip({ count, roomId, members }: LiveChipProps) {
  const mediaUrl = useMediaUrl();
  const openPersonCard = useOpenPersonCard();
  const lookup = useMembersOf(
    roomId,
    members.map((entry) => entry.userId)
  );

  const [cords, setCords] = useState<RectCords>();
  const menuRef = useRef<HTMLDivElement>(null);

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setCords(evt.currentTarget.getBoundingClientRect());
  };

  return (
    <PopOut
      anchor={cords}
      position="Top"
      align="Start"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: () => setCords(undefined),
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
            isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
            escapeDeactivates: stopPropagation,
            // The member list updates live and can empty out while the menu is open.
            fallbackFocus: () => menuRef.current as HTMLDivElement,
          }}
        >
          <Menu
            ref={menuRef}
            tabIndex={-1}
            style={{
              maxHeight: '75vh',
              maxWidth: toRem(300),
              display: 'flex',
            }}
          >
            <Box grow="Yes">
              <Scroll size="0" hideTrack visibility="Hover">
                <Box direction="Column" style={{ padding: config.space.S100 }}>
                  {members.map(({ key, userId }) => {
                    const member = lookup(userId);
                    const name = memberName(member, userId);
                    const avatarUrl = mediaUrl(member?.avatarUrl, 96);

                    return (
                      <MenuItem
                        key={key}
                        size="400"
                        variant="Surface"
                        radii="300"
                        style={{ paddingLeft: config.space.S200 }}
                        onClick={(evt) =>
                          openPersonCard(
                            roomId,
                            userId,
                            getMouseEventCords(evt.nativeEvent),
                            'Right'
                          )
                        }
                        before={
                          <Avatar size="200" radii="400">
                            <UserAvatar
                              userId={userId}
                              src={avatarUrl}
                              alt={name}
                              renderFallback={() => <Icon size="50" src={Icons.User} filled />}
                            />
                          </Avatar>
                        }
                      >
                        <Box direction="Column" style={{ minWidth: 0 }}>
                          <Text size="T300" truncate>
                            {name}
                          </Text>
                          {member?.nameAmbiguous && <IdBeside userId={userId} />}
                        </Box>
                      </MenuItem>
                    );
                  })}
                </Box>
              </Scroll>
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      <Chip
        variant="Surface"
        fill="Soft"
        before={<Badge variant="Critical" fill="Solid" size="200" />}
        after={<Icon size="50" src={cords ? Icons.ChevronBottom : Icons.ChevronTop} />}
        radii="Pill"
        aria-expanded={!!cords}
        onClick={handleOpenMenu}
      >
        <Text className={css.LiveChipText} as="span" size="L400" truncate>
          {count} Live
        </Text>
      </Chip>
    </PopOut>
  );
}
