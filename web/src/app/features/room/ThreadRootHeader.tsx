import React from 'react';
import { Icon, IconButton, Icons, Text, Box, Line, config } from 'folds';
import { OwnDirection } from '../../styles/Text.css';
import { ThreadHeader } from './ThreadRootHeader.css';

type ThreadRootHeaderProps = {
  /** The room the thread is in. */
  roomName: string;
  onBack: () => void;
};

/** Above a thread: that this is one, of which room, and the way back. */
export function ThreadRootHeader({ roomName, onBack }: ThreadRootHeaderProps) {
  const textStackMinHeight = `calc(${config.lineHeight.T300} + ${config.space.S100} + ${config.lineHeight.T200})`;

  return (
    <>
      <Box
        className={ThreadHeader}
        shrink="No"
        alignItems="Center"
        gap="200"
        style={{ padding: `${config.space.S200} ${config.space.S300}` }}
        data-testid="thread-header"
      >
        <IconButton
          variant="SurfaceVariant"
          size="300"
          radii="300"
          onClick={onBack}
          aria-label="Back to the room"
        >
          <Icon src={Icons.ArrowLeft} size="100" />
        </IconButton>
        <Box direction="Column" gap="100" style={{ minWidth: 0, minHeight: textStackMinHeight }}>
          <Box alignItems="Center" gap="100">
            <Icon src={Icons.Thread} size="100" />
            <Text size="T300" truncate style={{ lineHeight: config.lineHeight.T300 }}>
              Thread
            </Text>
          </Box>
          <Text
            size="T200"
            priority="300"
            dir="auto"
            className={OwnDirection}
            truncate
            style={{ lineHeight: config.lineHeight.T200 }}
          >
            {roomName}
          </Text>
        </Box>
      </Box>
      <Line variant="Background" size="300" />
    </>
  );
}
