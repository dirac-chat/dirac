import React from 'react';
import { Icon, Icons, MenuItem, Text } from 'folds';
import { useSetAtom } from 'jotai';
import { EventItem } from '../../../../backend/protocol.gen';
import { getMessageEmojis } from './messageEmojis';
import { useMessageViewerAtom } from './messageViewer';
import * as css from './styles.css';

export function MessageEmojisItem({
  roomId,
  item,
  onClose,
}: {
  roomId: string;
  item: EventItem;
  onClose: () => void;
}) {
  const setViewer = useSetAtom(useMessageViewerAtom());
  const emojis = getMessageEmojis(item);
  if (emojis.length === 0) return null;

  return (
    <MenuItem
      size="300"
      after={<Icon size="100" src={Icons.Smile} />}
      radii="300"
      onClick={() => {
        onClose();
        // Let the menu drawer's history.back() settle before opening its replacement.
        setTimeout(() => setViewer({ kind: 'emojis', roomId, emojis }), 100);
      }}
    >
      <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
        View emojis
      </Text>
    </MenuItem>
  );
}
