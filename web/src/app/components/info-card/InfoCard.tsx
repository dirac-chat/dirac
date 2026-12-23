import React, { ReactNode } from 'react';
import { Box, ContainerColor, Text, config } from 'folds';
import { BreakWord } from '../../styles/Text.css';
import { CutoutCard } from '../cutout-card';

type InfoCardProps = {
  variant: ContainerColor;
  title?: ReactNode;
  description?: ReactNode;
  after?: ReactNode;
  children?: ReactNode;
  /** Gives `after` a line of its own below the text. */
  stackActions?: boolean;
};
export function InfoCard({
  variant,
  title,
  description,
  after,
  children,
  stackActions,
}: InfoCardProps) {
  return (
    <CutoutCard variant={variant} style={{ padding: config.space.S200 }}>
      <Box direction="Column" gap="300">
        <Box alignItems="Center" gap="200" wrap={stackActions ? 'Wrap' : 'NoWrap'}>
          <Box grow="Yes" basis="No" direction="Column" gap="100" className={BreakWord}>
            {title && <Text size="L400">{title}</Text>}
            {description && <Text size="T200">{description}</Text>}
          </Box>
          {after && (
            <Box shrink="No" style={{ flexBasis: stackActions ? '100%' : undefined }}>
              {after}
            </Box>
          )}
        </Box>
        {children}
      </Box>
    </CutoutCard>
  );
}
