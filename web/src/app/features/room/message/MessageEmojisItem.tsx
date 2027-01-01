import React from 'react';
import { Icons } from 'folds';
import type { EventItem } from '../../../../backend/protocol.gen';
import { useOpenViewer } from './MenuItems';
import { Item } from './MenuLine';
import { getMessageEmojis } from './messageEmojis';

type MessageEmojisItemProps = { roomId: string; item: EventItem; onClose: () => void };

/** Opens the list of a message's custom emojis, where it has any. */
export function MessageEmojisItem({ roomId, item, onClose }: MessageEmojisItemProps) {
  const openViewer = useOpenViewer(onClose);
  const emojis = getMessageEmojis(item);
  if (emojis.length === 0) return null;

  return (
    <Item icon={Icons.Smile} onClick={() => openViewer({ kind: 'emojis', roomId, emojis })}>
      View emojis
    </Item>
  );
}
