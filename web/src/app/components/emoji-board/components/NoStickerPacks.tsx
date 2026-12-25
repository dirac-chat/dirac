import React from 'react';
import { Icon, Icons, Text } from 'folds';
import * as css from './styles.css';

/** What stands in the list of stickers while there is none. */
export function NoStickerPacks() {
  return (
    <div className={css.NoStickerPacks}>
      <Icon className={css.NoStickerPacksIcon} src={Icons.Sticker} size="600" />
      <Text>No sticker packs</Text>
      <Text priority="300" size="T200">
        Add stickers to your own pack in Settings or to a pack in room or space settings.
      </Text>
    </div>
  );
}
