import React, { ReactNode, useEffect, useRef, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Icon, IconSrc, Icons, Line, Menu, MenuItem, RectCords, Text, toRem } from 'folds';
import { PopOut } from '../../components/popout';
import { ACT, MeantPresses } from '../../hooks/useMeantPress';
import { stopPropagation } from '../../utils/keyboard';
import type { Entry } from './rules';
import * as css from './card.css';

/**
 * A menu that hangs on a button of the card: under it, or from below on a
 * phone. What is chosen is done once the menu is gone and its button has the
 * focus again: a question it asks can then take the focus for good.
 */
export function CardMenu({
  label,
  minWidth,
  button,
  children,
}: {
  label: string;
  minWidth: number;
  button: (open: boolean, toggle: (evt: React.MouseEvent<HTMLButtonElement>) => void) => ReactNode;
  children: (choose: (act: () => void) => void) => ReactNode;
}) {
  const [cords, setCords] = useState<RectCords>();
  const chosen = useRef<() => void>(undefined);
  const close = () => setCords(undefined);
  const choose = (act: () => void) => {
    chosen.current = act;
    close();
  };
  const open = cords !== undefined;
  useEffect(() => {
    const act = chosen.current;
    if (open || !act) return;
    chosen.current = undefined;
    // The menu gives the focus back in a timer of its own, set before this one.
    setTimeout(act);
  }, [open]);
  return (
    <>
      {button(open, (evt) => setCords(evt.currentTarget.getBoundingClientRect()))}
      <PopOut
        anchor={cords}
        position="Bottom"
        align="End"
        offset={5}
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: close,
              clickOutsideDeactivates: true,
              escapeDeactivates: stopPropagation,
              isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
              isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
            }}
          >
            <Menu
              role="menu"
              aria-label={label}
              className={css.MenuScroll}
              style={{ minWidth: toRem(minWidth), maxWidth: toRem(320) }}
            >
              {children(choose)}
            </Menu>
          </FocusTrap>
        }
      />
    </>
  );
}

type Item = { icon: IconSrc; words: string; critical?: boolean };

const ITEMS: Record<Exclude<Entry, 'serverRooms'>, Item> = {
  copyLink: { icon: Icons.Link, words: 'Copy user link' },
  openServer: { icon: Icons.External, words: 'Open in Browser' },
  verify: { icon: Icons.ShieldUser, words: 'Verify…' },
  hideMedia: { icon: Icons.Photo, words: 'Hide media' },
  showMedia: { icon: Icons.Photo, words: 'Unhide media' },
  blockMentions: { icon: Icons.BellMute, words: 'Block mentions' },
  allowMentions: { icon: Icons.Bell, words: 'Allow mentions' },
  block: { icon: Icons.Prohibited, words: 'Block', critical: true },
  unblock: { icon: Icons.Prohibited, words: 'Unblock' },
  report: { icon: Icons.Warning, words: 'Report…', critical: true },
  permissions: { icon: Icons.Shield, words: 'Permissions' },
  kick: { icon: Icons.ArrowGoLeft, words: 'Kick…', critical: true },
  ban: { icon: Icons.Prohibited, words: 'Ban…', critical: true },
};

/** Everything rarer than a message, behind the button at the top of the card. */
export function MoreMenu({
  name,
  server,
  roomName,
  groups,
  onChoose,
}: {
  name: string;
  server: string;
  roomName: string;
  groups: Entry[][];
  onChoose: (entry: Entry) => void;
}) {
  const label = `More about ${name}`;
  const itemOf = (entry: Entry): Item =>
    entry === 'serverRooms' ? { icon: Icons.Explore, words: `Rooms on ${server}` } : ITEMS[entry];
  return (
    <CardMenu
      label={label}
      minWidth={200}
      button={(open, toggle) => (
        <button
          type="button"
          className={css.Plate}
          aria-label={label}
          title={label}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
        >
          <Icon size="100" src={Icons.HorizontalDots} />
        </button>
      )}
    >
      {(choose) => (
        // What is known of a person can come, or change, while it is open. Also what comes
        // last moves the rest, in a sheet or at the edge of the window.
        <MeantPresses offered={groups.flat().join(' ')}>
          {groups.map((group, index) => (
            <React.Fragment key={group[0]}>
              {index > 0 && <Line variant="Surface" size="300" />}
              <div className={css.MenuGroup}>
                {index === groups.length - 1 && (
                  <Text size="L400" className={css.MenuHeading}>
                    In <bdi>{roomName}</bdi>
                  </Text>
                )}
                {group.map((entry) => {
                  const { icon, words, critical } = itemOf(entry);
                  return (
                    <MenuItem
                      key={entry}
                      type="button"
                      role="menuitem"
                      size="300"
                      radii="300"
                      variant={critical ? 'Critical' : 'Surface'}
                      fill="None"
                      before={<Icon size="100" src={icon} />}
                      onClick={() => choose(() => onChoose(entry))}
                      {...ACT}
                    >
                      <Text as="span" size="T300">
                        {words}
                      </Text>
                    </MenuItem>
                  );
                })}
              </div>
            </React.Fragment>
          ))}
        </MeantPresses>
      )}
    </CardMenu>
  );
}
