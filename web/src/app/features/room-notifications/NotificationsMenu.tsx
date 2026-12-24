import React, { ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { Icon, IconSrc, Icons, Line, Menu, MenuItem, Text } from 'folds';
import { AT_ROOM_ICON, MUTE_ICON, iconOf } from '../preferences/levels';
import type { RoomNotifications } from './useRoomNotifications';
import * as css from './notifications.css';

type Told = { words: string; top: number };

/** Between the box and the edge of the window, in px. */
const EDGE = 8;

/** What the option under the pointer or the focus does, beside the menu. */
function Does({ told, menu }: { told: Told; menu: HTMLElement | null }) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ side: 'left' | 'right'; top: number }>();
  useLayoutEffect(() => {
    if (!menu || !ref.current) return;
    const at = menu.getBoundingClientRect();
    const { offsetWidth, offsetHeight } = ref.current;
    const fits = at.right + offsetWidth + EDGE * 2 <= window.innerWidth;
    const lowest = window.innerHeight - EDGE - offsetHeight - at.top;
    setPlace({ side: fits ? 'right' : 'left', top: Math.min(told.top, lowest) });
  }, [told, menu]);
  return (
    <div
      ref={ref}
      className={css.Does}
      data-side={place?.side ?? 'right'}
      style={{ top: place?.top ?? told.top }}
      aria-hidden
    >
      <Text size="T300">{told.words}</Text>
    </div>
  );
}

/** What a room notifies about, as the menu beside the menu of the room. */
export function NotificationsMenu({ of }: { of: RoomNotifications }) {
  const side = useRef<HTMLDivElement>(null);
  const [told, setTold] = useState<Told>();
  const tells = (words: string) => {
    const tell = (evt: { currentTarget: HTMLElement }) =>
      setTold({
        words,
        top:
          evt.currentTarget.getBoundingClientRect().top -
          (side.current?.getBoundingClientRect().top ?? 0),
      });
    return { onPointerEnter: tell, onFocus: tell, 'aria-description': words };
  };
  const flip = (
    icon: IconSrc,
    name: string,
    on: boolean,
    does: string,
    set: (on: boolean) => void,
    off = false
  ) => (
    <MenuItem
      size="300"
      variant="Surface"
      radii="300"
      role="menuitemcheckbox"
      aria-checked={on}
      disabled={off}
      onClick={() => set(!on)}
      before={<Icon size="100" src={icon} filled={on} />}
      after={<span className={css.Checked}>{on && <Icon size="100" src={Icons.Check} />}</span>}
      {...tells(does)}
    >
      <Text as="span" size="T300" style={{ flexGrow: 1 }}>
        {name}
      </Text>
    </MenuItem>
  );
  const line: ReactNode = <Line variant="Surface" size="300" />;
  return (
    <div ref={side} className={css.Side} onPointerLeave={() => setTold(undefined)}>
      <Menu role="menu" aria-label="Notifications">
        <div className={css.Rows}>
          {flip(MUTE_ICON, 'Mute this room', of.muted, of.does.mute, of.setMuted)}
        </div>
        {of.groups.map((group) => (
          <React.Fragment key={group.kind}>
            {line}
            <div className={css.Rows} role="group" aria-label={group.name}>
              <Text size="L400" priority="300" className={css.Heading}>
                {group.name}
              </Text>
              {group.options.map((option) => (
                <MenuItem
                  key={option.name}
                  size="300"
                  variant="Surface"
                  radii="300"
                  role="menuitemradio"
                  aria-checked={option.chosen}
                  disabled={of.muted}
                  onClick={() => of.choose(group.kind, option.level)}
                  before={<Icon size="100" src={iconOf(option.level)} filled={option.chosen} />}
                  after={
                    <span className={css.Now}>
                      {option.now && (
                        <Text as="span" size="T200" priority="300">
                          {option.now}
                        </Text>
                      )}
                      <span className={css.Checked}>
                        {option.chosen && <Icon size="100" src={Icons.Check} />}
                      </span>
                    </span>
                  }
                  {...tells(option.does)}
                >
                  <Text as="span" size="T300" style={{ flexGrow: 1 }}>
                    {option.name}
                  </Text>
                </MenuItem>
              ))}
            </div>
          </React.Fragment>
        ))}
        {line}
        <div className={css.Rows}>
          {flip(
            AT_ROOM_ICON,
            'Let @room notify you',
            of.atRoom,
            of.does.atRoom,
            of.setAtRoom,
            of.muted
          )}
        </div>
      </Menu>
      {told && <Does told={told} menu={side.current} />}
    </div>
  );
}
