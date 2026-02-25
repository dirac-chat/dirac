import React from 'react';
import { Icon, IconButton, Icons, Text, Box, Line, config } from 'folds';
import { Thread } from 'matrix-js-sdk';
import { getThreadPreview, getThreadTitle } from '../../utils/threadPreview';

type ThreadRootHeaderProps = {
  thread: Thread;
  onBack: () => void;
};

export function ThreadRootHeader({ thread, onBack }: ThreadRootHeaderProps) {
  const textStackMinHeight = `calc(${config.lineHeight.T300} + ${config.space.S100} + ${config.lineHeight.T200})`;

  return (
    <>
      <Box
        shrink="No"
        alignItems="Center"
        gap="200"
        style={{ padding: `${config.space.S200} ${config.space.S300}` }}
      >
        <IconButton variant="SurfaceVariant" size="300" radii="300" onClick={onBack}>
          <Icon src={Icons.ArrowLeft} size="100" />
        </IconButton>
        <Box direction="Column" gap="100" style={{ minWidth: 0, minHeight: textStackMinHeight }}>
          <Box alignItems="Center" gap="100">
            <Icon src={Icons.Thread} size="100" />
            <Text size="T300" truncate style={{ lineHeight: config.lineHeight.T300 }}>
              {getThreadTitle(thread)}
            </Text>
          </Box>
          <Text size="T200" priority="300" truncate style={{ lineHeight: config.lineHeight.T200 }}>
            {getThreadPreview(thread)}
          </Text>
        </Box>
      </Box>
      <Line variant="Background" size="300" />
    </>
  );
}
