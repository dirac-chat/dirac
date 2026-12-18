import React from 'react';
import { Box, Line, Text } from 'folds';

export function OrDivider() {
  return (
    <Box gap="400" alignItems="Center">
      <Line
        style={{ flexGrow: 1, borderColor: 'currentColor', opacity: 0.24 }}
        direction="Horizontal"
        size="300"
        variant="Surface"
      />
      <Text size="L400" priority="400">
        OR
      </Text>
      <Line
        style={{ flexGrow: 1, borderColor: 'currentColor', opacity: 0.24 }}
        direction="Horizontal"
        size="300"
        variant="Surface"
      />
    </Box>
  );
}
