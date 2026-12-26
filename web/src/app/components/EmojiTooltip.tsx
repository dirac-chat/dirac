import React, { ReactNode } from 'react';
import { Box, Text, Tooltip } from 'folds';
import { PackMedia } from './PackMedia';
import * as css from './EmojiTooltip.css';
import { usePictureHeld } from '../state/hooks/picturesHeld';

type EmojiTooltipProps = {
  emoji: string;
  children: ReactNode;
};

export function EmojiTooltip({ emoji, children }: EmojiTooltipProps) {
  const held = usePictureHeld(emoji);
  if (held) {
    return (
      <Tooltip>
        <Text size="T300">{children}</Text>
      </Tooltip>
    );
  }
  return (
    <Tooltip className={css.Tooltip}>
      <Box
        className={css.Preview}
        alignItems="Center"
        justifyContent="Start"
        shrink="No"
        aria-hidden
      >
        {emoji.startsWith('mxc://') ? (
          <PackMedia
            interactive={false}
            className={css.Image}
            mxc={emoji}
            size={96}
            style={{ height: '100%' }}
            alt=""
          />
        ) : (
          <span className={css.Unicode}>{emoji}</span>
        )}
      </Box>
      <Text className={css.Description} size="T300">
        {children}
      </Text>
    </Tooltip>
  );
}
