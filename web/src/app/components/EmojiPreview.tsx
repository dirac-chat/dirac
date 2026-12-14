import React from 'react';
import { Box, Text } from 'folds';
import { PackMedia } from './PackMedia';
import * as css from './EmojiPreview.css';

type EmojiPreviewProps = {
  emoji: string;
  shortcode?: string;
  roomId?: string;
};

export function EmojiPreview({ emoji, shortcode, roomId }: EmojiPreviewProps) {
  return (
    <Box className={css.Preview} direction="Column" alignItems="Center" gap="300">
      <Box className={css.ImageSlot} alignItems="Center" justifyContent="Center" aria-hidden>
        {emoji.startsWith('mxc://') ? (
          <PackMedia
            asked
            key={emoji}
            mxc={emoji}
            roomId={roomId}
            size={160}
            style={{ width: '100%', height: '100%' }}
            className={css.Image}
            interactive={false}
            alt=""
          />
        ) : (
          emoji
        )}
      </Box>
      {shortcode && (
        <Text className={css.Shortcode} size="T300">
          :<b>{shortcode.replace(/^:|:$/g, '')}</b>:
        </Text>
      )}
    </Box>
  );
}
