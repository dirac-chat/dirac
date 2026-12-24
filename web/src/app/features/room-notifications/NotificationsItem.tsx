import React, { useEffect, useRef, useState } from 'react';
import { Icon, Icons, MenuItem, RectCords, Text } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import type { RoomSummary } from '../../../backend/protocol.gen';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { PopOut } from '../../components/popout';
import { useMenuInDrawer } from '../../hooks/usePointerInput';
import { stopPropagation } from '../../utils/keyboard';
import { useOpenSettings } from '../preferences/useSettingsPlace';
import { NotificationsMenu } from './NotificationsMenu';
import { useRoomNotifications } from './useRoomNotifications';
import * as css from './notifications.css';

/** The pointer rests this long on the row before the menu opens, in ms. */
const OPENS_AFTER = 120;
/** So long another row may have the pointer that comes no nearer to the open menu, in ms. */
const CLOSES_AFTER = 300;

/**
 * The row of a room's menu that leads to what the room notifies about: with
 * a mouse or keys a menu beside it, with a finger the page of the settings,
 * where there is room to say what each choice does.
 */
export function NotificationsItem({
  room,
  requestClose,
}: {
  room: RoomSummary;
  requestClose: () => void;
}) {
  const of = useRoomNotifications(room);
  const openSettings = useOpenSettings();
  const row = useRef<HTMLButtonElement>(null);
  const beside = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const byKey = useRef(false);
  const [anchor, setAnchor] = useState<RectCords>();
  const byFinger = useMenuInDrawer(true);
  const open = (key = false) => {
    clearTimeout(timer.current);
    byKey.current = key;
    setAnchor(row.current?.getBoundingClientRect());
  };
  const close = () => {
    clearTimeout(timer.current);
    setAnchor(undefined);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  // Another row of the same menu closes it, unless the pointer only crosses it.
  useEffect(() => {
    if (!anchor) return undefined;
    const menu = row.current?.parentElement?.parentElement;
    let leaving: ReturnType<typeof setTimeout> | undefined;
    const onMove = (evt: PointerEvent) => {
      // A mouse that lies still closes nothing the keys opened.
      if (!evt.movementX && !evt.movementY) return;
      const at = evt.target as Node;
      const elsewhere = !!menu?.contains(at) && !row.current?.contains(at);
      const right = (beside.current?.getBoundingClientRect().left ?? 0) > evt.clientX;
      const nearer = right ? evt.movementX > 0 : evt.movementX < 0;
      if (!elsewhere || nearer) {
        clearTimeout(leaving);
        leaving = undefined;
      }
      if (elsewhere) leaving ??= setTimeout(() => setAnchor(undefined), CLOSES_AFTER);
    };
    document.addEventListener('pointermove', onMove);
    return () => {
      clearTimeout(leaving);
      document.removeEventListener('pointermove', onMove);
    };
  }, [anchor]);

  return (
    <PopOut
      anchor={anchor}
      offset={5}
      position="Right"
      align="Start"
      // Its layer covers the window: the menu this one belongs to stays in reach.
      className={css.Through}
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: () =>
              (byKey.current &&
                beside.current?.querySelector<HTMLElement>(
                  '[role=menuitemradio][aria-checked=true]'
                )) ||
              false,
            returnFocusOnDeactivate: byKey.current,
            onDeactivate: close,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
            isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
            escapeDeactivates: (evt: KeyboardEvent) => stopPropagation(evt),
          }}
        >
          <div
            ref={beside}
            role="presentation"
            className={css.Reachable}
            onKeyDown={(evt) => {
              if (evt.key !== 'ArrowLeft') return;
              evt.preventDefault();
              close();
              row.current?.focus();
            }}
          >
            <NotificationsMenu of={of} />
          </div>
        </FocusTrap>
      }
    >
      <MenuItem
        ref={row}
        size="300"
        radii="300"
        aria-haspopup={byFinger ? undefined : 'menu'}
        aria-expanded={byFinger ? undefined : !!anchor}
        aria-pressed={!!anchor}
        after={
          <span className={css.Opens}>
            {of.short && (
              <Text as="span" size="T200">
                {of.short}
              </Text>
            )}
            <Icon size="100" src={Icons.ChevronRight} />
          </span>
        }
        onPointerEnter={(evt) => {
          if (byFinger || evt.pointerType === 'touch') return;
          timer.current = setTimeout(open, OPENS_AFTER);
        }}
        onPointerLeave={() => clearTimeout(timer.current)}
        onKeyDown={(evt) => {
          if (evt.key === 'ArrowRight') open(true);
        }}
        onClick={(evt) => {
          if (byFinger) {
            openSettings({ room: room.roomId, page: 'mine-notifications' });
            requestClose();
          } else open(evt.detail === 0);
        }}
      >
        <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
          Notifications
        </Text>
      </MenuItem>
    </PopOut>
  );
}
