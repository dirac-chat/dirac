import React from 'react';
import { Icon, Icons, Text } from 'folds';
import { useAtom } from 'jotai';
import { searchModalAtom } from '../../state/searchModal';
import { commandShortcuts } from '../../utils/modKey';
import { KeySymbol } from '../../utils/key-symbol';
import * as css from './FindRoomBar.css';

/**
 * A slim bar at the top of the room list: it opens Find Rooms, the same
 * dialog as Ctrl+K (Cmd+K on a Mac or an iPad). It stays put while the list scrolls.
 */
export function FindRoomBar() {
  const [opened, setOpen] = useAtom(searchModalAtom);
  const mac = commandShortcuts();

  return (
    <div className={css.Row}>
      <button
        type="button"
        className={css.Bar}
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={opened}
        aria-keyshortcuts={mac ? 'Meta+K' : 'Control+K'}
        data-testid="find-room-bar"
      >
        <Icon className={css.Glyph} src={Icons.Search} size="100" />
        <Text as="span" size="T300" truncate className={css.Label}>
          Find a room
        </Text>
        <kbd className={css.Hint} aria-hidden>
          {mac ? `${KeySymbol.Command} K` : 'Ctrl K'}
        </kbd>
      </button>
    </div>
  );
}
