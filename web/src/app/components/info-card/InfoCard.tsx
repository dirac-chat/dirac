import { Box, ContainerColor, Text } from 'folds';
import React, { ReactNode } from 'react';
import classNames from 'classnames';
import { BreakWord } from '../../styles/Text.css';
import { ContainerColor as ContainerClr } from '../../styles/ContainerColor.css';
import * as css from './styles.css';

type InfoCardProps = {
  variant?: ContainerColor;
  title?: ReactNode;
  description?: ReactNode;
  before?: ReactNode;
  after?: ReactNode;
  children?: ReactNode;
  stackActions?: boolean;
};
export function InfoCard({
  variant = 'Primary',
  title,
  description,
  before,
  after,
  children,
  stackActions,
}: InfoCardProps) {
  return (
    <Box
      direction="Column"
      className={classNames(css.InfoCard, ContainerClr({ variant }))}
      gap="300"
    >
      <Box gap="200" alignItems="Center" wrap={stackActions ? 'Wrap' : undefined}>
        {before && (
          <Box shrink="No" alignSelf="Start">
            {before}
          </Box>
        )}
        <Box
          grow="Yes"
          direction="Column"
          gap="100"
          style={stackActions ? { flexBasis: 0, minWidth: 0 } : undefined}
        >
          {title && (
            <Text size="L400" className={BreakWord}>
              {title}
            </Text>
          )}
          {description && (
            <Text size="T200" className={BreakWord}>
              {description}
            </Text>
          )}
        </Box>
        {after && (
          <Box shrink="No" style={stackActions ? { flexBasis: '100%', minWidth: 0 } : undefined}>
            {after}
          </Box>
        )}
      </Box>
      {children}
    </Box>
  );
}
