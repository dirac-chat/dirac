import React from 'react';
import { Box, Header, Icon, IconButton, Icons, Text } from 'folds';
import { EmojiPreview } from '../../../components/EmojiPreview';
import { MessageEmoji } from './messageEmojis';
import * as css from './MessageEmojisViewer.css';

export function MessageEmojisViewer({
  emojis,
  roomId,
  requestClose,
}: {
  emojis: MessageEmoji[];
  roomId: string;
  requestClose: () => void;
}) {
  return (
    <Box direction="Column">
      <Header className={css.Header} variant="Surface" size="600">
        <Box grow="Yes">
          <Text size="H3">Emojis</Text>
        </Box>
        <IconButton size="300" aria-label="Close emojis" onClick={requestClose}>
          <Icon src={Icons.Cross} />
        </IconButton>
      </Header>
      <div className={css.Emojis}>
        {emojis.map(({ mxc, shortcode }) => (
          <EmojiPreview key={mxc} emoji={mxc} shortcode={shortcode} roomId={roomId} />
        ))}
      </div>
    </Box>
  );
}
