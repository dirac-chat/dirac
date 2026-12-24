import React from 'react';
import { Icon, Icons, Text } from 'folds';
import * as css from './styles.css';

/** What stands in the list of stickers while there is none. */
export function NoStickerPacks() {
  return (
    <div className={css.NoStickerPacks}>
      <Icon className={css.NoStickerPacksIcon} src={Icons.Sticker} size="600" />
      <Text>No Sticker Packs!</Text>
      <Text priority="300" size="T200">
        Add stickers from user, room or space settings.
      </Text>
    </div>
  );
}
