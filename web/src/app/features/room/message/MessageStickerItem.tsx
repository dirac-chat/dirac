import React from 'react';
import { Icon, Icons, MenuItem, Text } from 'folds';
import { useSetAtom } from 'jotai';
import { EventItem } from '../../../../backend/protocol.gen';
import { useOwnPack } from '../../preferences/packs/useOwnPack';
import { ownOf } from '../../own-pack/ownPictures';
import { useSeenHidden } from '../../own-pack/useSeenHidden';
import { MessageEmoji, stickerOf } from './messageEmojis';
import { useMessageViewerAtom } from './messageViewer';
import * as css from './styles.css';

type ItemProps = { roomId: string; onClose: () => void };

function AddStickerItem({ roomId, sticker, onClose }: ItemProps & { sticker: MessageEmoji }) {
  const setViewer = useSetAtom(useMessageViewerAtom());
  const { known, content } = useOwnPack();
  const hidden = useSeenHidden(sticker);
  if (hidden || !known || ownOf(content, sticker.mxc)) return null;
  return (
    <MenuItem
      size="300"
      after={<Icon size="100" src={Icons.Plus} />}
      radii="300"
      onClick={() => {
        onClose();
        // As for the emojis of a message: the menu's drawer has to be gone first.
        setTimeout(
          () => setViewer({ kind: 'emojis', roomId, emojis: [sticker], sticker: true }),
          100
        );
      }}
    >
      <Text className={css.MessageMenuItemText} as="span" size="T300" truncate>
        Add to your pack
      </Text>
    </MenuItem>
  );
}

/** For a sticker that is shown, and that the user's own pack does not have. */
export function MessageStickerItem({ item, ...props }: ItemProps & { item: EventItem }) {
  const sticker = stickerOf(item);
  return sticker ? <AddStickerItem sticker={sticker} {...props} /> : null;
}
