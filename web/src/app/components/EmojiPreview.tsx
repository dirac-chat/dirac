import React from 'react';
import { Box, Button, Icon, Icons, Text } from 'folds';
import { PackMedia } from './PackMedia';
import * as css from './EmojiPreview.css';
import { askForPicture, usePictureHeld } from '../state/hooks/picturesHeld';

type EmojiPreviewProps = {
  emoji: string;
  shortcode?: string;
};

export function EmojiPreview({ emoji, shortcode }: EmojiPreviewProps) {
  const held = usePictureHeld(emoji);
  if (held) {
    return (
      <Box className={css.Preview} direction="Column" alignItems="Center" gap="300">
        <Button
          variant="Secondary"
          size="300"
          radii="300"
          onClick={() => askForPicture(emoji)}
          before={<Icon size="100" src={Icons.Photo} filled />}
        >
          <Text size="B300">View</Text>
        </Button>
        {shortcode && (
          <Text className={css.Shortcode} size="T300">
            :<b>{shortcode.replace(/^:|:$/g, '')}</b>:
          </Text>
        )}
      </Box>
    );
  }
  return (
    <Box className={css.Preview} direction="Column" alignItems="Center" gap="300">
      <Box className={css.ImageSlot} alignItems="Center" justifyContent="Center" aria-hidden>
        {emoji.startsWith('mxc://') ? (
          <PackMedia
            key={emoji}
            mxc={emoji}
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
