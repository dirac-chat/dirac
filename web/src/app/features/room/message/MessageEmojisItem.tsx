import React from 'react';
import { Icon, Icons, MenuItem, Text } from 'folds';
import { MatrixEvent, Room } from 'matrix-js-sdk';
import { useSetAtom } from 'jotai';
import { getMessageEmojis } from './messageEmojis';
import { messageViewerAtom } from './messageViewer';
import * as css from './styles.css';

export function MessageEmojisItem({
  room,
  mEvent,
  onClose,
}: {
  room: Room;
  mEvent: MatrixEvent;
  onClose: () => void;
}) {
  const setViewer = useSetAtom(messageViewerAtom);
  const emojis = getMessageEmojis(room, mEvent);
  if (emojis.length === 0) return null;

  return (
    <MenuItem
      size="300"
      after={<Icon size="100" src={Icons.Smile} />}
      radii="300"
      onClick={() => {
        onClose();
        // Let the menu drawer's history.back() settle before opening its replacement.
        setTimeout(() => setViewer({ kind: 'emojis', roomId: room.roomId, emojis }), 100);
      }}
    >
      <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
        View emojis
      </Text>
    </MenuItem>
  );
}
