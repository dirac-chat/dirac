import React from 'react';
import { Box, Icon, Icons, Text } from 'folds';
import * as css from './styles.css';

export function NoStickerPacks() {
  return (
    <div className={css.NoStickerPacks}>
      <Icon size="600" src={Icons.Sticker} />
      <Box direction="Column">
        <Text align="Center">No Sticker Packs!</Text>
        <Text size="T200" priority="300" align="Center">
          Add stickers from user, room or space settings.
        </Text>
      </Box>
    </div>
  );
}
