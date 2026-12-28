import React, { MouseEvent, useEffect, useRef, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Chip, Icon, Icons, Menu, MenuItem, RectCords, Text, config } from 'folds';
import { useCommand } from '../../../backend/hooks';
import type { RoomSummary, SearchFilter } from '../../../backend/protocol.gen';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { PopOut } from '../../components/popout';
import { useSetting } from '../../state/preferences';
import { copyToClipboard } from '../../utils/dom';
import { stopPropagation } from '../../utils/keyboard';
import { resultTarget, threadOf } from './resultTarget';
import { debugCopy, heldHit, useSearchIndexStateRef } from './searchIndex';
import { withCursor } from './searchPlace';
import type { ResultItem } from './useMessageSearch';

/** What a copy for developers says besides the result itself. */
export type DebugContext = {
  room: RoomSummary;
  highlights: string[];
  searchTerm?: string;
  debugFilter?: SearchFilter;
};

/** The one thing in the menu of "Open", for developers. */
function CopyDebugData({
  item,
  context,
  onDone,
}: {
  item: ResultItem;
  context: DebugContext;
  onDone: () => void;
}) {
  const command = useCommand();
  const indexState = useSearchIndexStateRef();
  const { room, highlights, searchTerm, debugFilter } = context;

  const copy = async () => {
    onDone();
    const { event } = item;
    const target = resultTarget(event);
    const indexed = await command('search.message', {
      roomId: room.roomId,
      eventId: event.event_id,
      debugFilter: item.indexed ? debugFilter : undefined,
    }).then(
      (reply) => heldHit(reply, indexState.current),
      () => undefined
    );
    copyToClipboard(
      debugCopy(
        {
          roomId: room.roomId,
          roomName: room.name,
          event,
          item,
          mainEventId: target.eventId,
          openThreadRootId: target.threadRootId,
        },
        indexed,
        highlights,
        searchTerm,
        debugFilter
      )
    );
  };
  return (
    <Menu variant="Surface" style={{ padding: config.space.S100 }}>
      <MenuItem size="300" radii="300" onClick={copy}>
        <Text size="T300">Copy Debug Data</Text>
      </MenuItem>
    </Menu>
  );
}

/** Where the person is, wherever the list was scrolled to meanwhile. */
const placeNow = () => withCursor(window.location.href, undefined);
/** Counts what was opened from any list of results. */
let opened = 0;

type OpenResultProps = {
  item: ResultItem;
  debug: DebugContext;
  /** Beside a room, where there is no room for the word. */
  narrow: boolean;
  label?: string;
  onOpen: (roomId: string, eventId: string, threadRootId?: string) => void;
};

/** The way from a result to its message in the room, in its thread if it has one. */
export function OpenResult({ item, debug, narrow, label, onOpen }: OpenResultProps) {
  const command = useCommand();
  const [developerTools] = useSetting('developerTools');
  const [menu, setMenu] = useState<RectCords>();
  const { roomId } = debug.room;
  const target = resultTarget(item.event);

  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  const open = async () => {
    opened += 1;
    if (!target.ofEdit) {
      onOpen(roomId, target.eventId, target.threadRootId);
      return;
    }
    // Only the message itself says what thread it is in. Whoever goes
    // elsewhere until it is read stays there.
    const mine = opened;
    const from = placeNow();
    const thread = await command('event.raw', { roomId, eventId: target.eventId }).then(
      (raw) => threadOf({ ...(raw as object), event_id: target.eventId }),
      () => undefined
    );
    if (here.current && mine === opened && from === placeNow()) {
      onOpen(roomId, target.eventId, thread);
    }
  };
  const openMenu = (evt: MouseEvent) => {
    evt.preventDefault();
    setMenu({ x: evt.clientX, y: evt.clientY, width: 0, height: 0 });
  };
  const closeMenu = () => setMenu(undefined);

  return (
    <PopOut
      anchor={menu}
      position="Bottom"
      align="Start"
      offset={4}
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: closeMenu,
            escapeDeactivates: stopPropagation,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
          }}
        >
          <CopyDebugData item={item} context={debug} onDone={closeMenu} />
        </FocusTrap>
      }
    >
      <Chip
        type="button"
        variant="Secondary"
        radii="400"
        data-event-id={target.eventId}
        title={narrow ? 'Open' : undefined}
        aria-label={label ?? (narrow ? 'Open' : undefined)}
        onClick={open}
        onContextMenu={developerTools ? openMenu : undefined}
      >
        {narrow ? <Icon size="50" src={Icons.ArrowRight} /> : <Text size="T200">Open</Text>}
      </Chip>
    </PopOut>
  );
}
