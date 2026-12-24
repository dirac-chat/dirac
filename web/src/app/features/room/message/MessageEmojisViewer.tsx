import React from 'react';
import { Box, Header, Icon, IconButton, Icons, Text } from 'folds';
import { EmojiPreview } from '../../../components/EmojiPreview';
import { AddToPack } from '../../own-pack';
import { MessageEmoji } from './messageEmojis';
import * as css from './MessageEmojisViewer.css';

/** Emojis, or a sticker, looked at by themselves. */
export function MessageEmojisViewer({
  emojis,
  sticker,
  adds,
  roomId,
  requestClose,
}: {
  emojis: MessageEmoji[];
  sticker?: boolean;
  /** Opened to add the first of them. */
  adds?: boolean;
  roomId?: string;
  requestClose: () => void;
}) {
  let title = emojis.length === 1 ? 'Emoji' : 'Emojis';
  if (sticker) title = 'Sticker';
  return (
    <Box direction="Column">
      <Header className={css.Header} variant="Surface" size="600">
        <Box grow="Yes">
          <Text size="H3">{title}</Text>
        </Box>
        <IconButton size="300" aria-label="Close emojis" onClick={requestClose}>
          <Icon src={Icons.Cross} />
        </IconButton>
      </Header>
      <div className={css.Emojis}>
        {emojis.map((emoji, at) => (
          <div key={emoji.mxc} className={css.Emoji}>
            <EmojiPreview
              emoji={emoji.mxc}
              shortcode={sticker ? undefined : emoji.shortcode}
              roomId={roomId}
            />
            <AddToPack
              seen={{ ...emoji, kind: sticker ? 'sticker' : 'emoji' }}
              opened={adds && at === 0}
            />
          </div>
        ))}
      </div>
    </Box>
  );
}
