import React from 'react';
import { Icon, IconButton, Icons, Text, Box, Line, config } from 'folds';
import { Thread } from 'matrix-js-sdk';
import { getThreadPreview, getThreadTitle } from '../../utils/threadPreview';

type ThreadRootHeaderProps = {
  thread: Thread;
  onBack: () => void;
};

export function ThreadRootHeader({ thread, onBack }: ThreadRootHeaderProps) {
  return (
    <>
      <Box
        alignItems="Center"
        gap="200"
        style={{ padding: `${config.space.S200} ${config.space.S300}` }}
      >
        <IconButton variant="SurfaceVariant" size="300" radii="300" onClick={onBack}>
          <Icon src={Icons.ArrowLeft} size="100" />
        </IconButton>
        <Box direction="Column" style={{ minWidth: 0 }}>
          <Box alignItems="Center" gap="100">
            <Icon src={Icons.Thread} size="100" />
            <Text size="T300" truncate>
              {getThreadTitle(thread)}
            </Text>
          </Box>
          <Text size="T200" priority="300" truncate>
            {getThreadPreview(thread)}
          </Text>
        </Box>
      </Box>
      <Line variant="Background" size="300" />
    </>
  );
}
