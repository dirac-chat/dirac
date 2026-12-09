import React, { ReactNode } from 'react';
import { Box, Text } from 'folds';
import { BreakWord } from '../../styles/Text.css';

type SettingTileProps = {
  title?: ReactNode;
  description?: ReactNode;
  before?: ReactNode;
  after?: ReactNode;
  children?: ReactNode;
  stackActions?: boolean;
};
export function SettingTile({
  title,
  description,
  before,
  after,
  children,
  stackActions,
}: SettingTileProps) {
  return (
    <Box
      alignItems={stackActions ? 'Start' : 'Center'}
      gap="300"
      style={stackActions ? { flexWrap: 'wrap' } : undefined}
    >
      {before && <Box shrink="No">{before}</Box>}
      <Box
        grow="Yes"
        direction="Column"
        gap="100"
        style={stackActions ? { flexBasis: 0, minWidth: 0 } : undefined}
      >
        {title && (
          <Text className={BreakWord} size="T300">
            {title}
          </Text>
        )}
        {description && (
          <Text className={BreakWord} size="T200" priority="300">
            {description}
          </Text>
        )}
        {children}
      </Box>
      {after && (
        <Box shrink="No" style={stackActions ? { flexBasis: '100%', minWidth: 0 } : undefined}>
          {after}
        </Box>
      )}
    </Box>
  );
}
