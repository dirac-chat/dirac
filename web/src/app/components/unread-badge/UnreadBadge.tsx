import React, { CSSProperties, ReactNode } from 'react';
import { Box, Badge, toRem, Text } from 'folds';
import { millify } from '../../plugins/millify';
import { diracColor } from '../../../colors.css';

type UnreadBadgeProps = {
  highlight?: boolean;
  count: number;
};
const styles: CSSProperties = {
  minWidth: toRem(16),
};
// A mention count is drawn in the count's own red, which keeps white text
// readable in both themes.
const mentionStyle: CSSProperties = {
  backgroundColor: diracColor.MentionCount,
  color: diracColor.OnMentionCount,
};
/**
 * What a badge and its color say, as the description of the control it is on:
 * a tile's name leaves its badge out, and a row under the focus shows none.
 */
export const unreadDescription = (unread?: {
  total: number;
  highlight: number;
}): string | undefined => {
  if (!unread) return undefined;
  if (unread.total === 0) return 'Unread';
  if (unread.highlight === 0) return `${unread.total} unread`;
  // A mention, or an invite.
  return `${unread.total} unread, ${unread.highlight} of them for you`;
};

export function UnreadBadgeCenter({ children }: { children: ReactNode }) {
  return (
    <Box as="span" style={styles} shrink="No" alignItems="Center" justifyContent="Center">
      {children}
    </Box>
  );
}

export function UnreadBadge({ highlight, count }: UnreadBadgeProps) {
  return (
    <Badge
      variant={highlight ? 'Critical' : 'Secondary'}
      size={count > 0 ? '400' : '200'}
      fill="Solid"
      radii="Pill"
      outlined={false}
      data-testid="unread-badge"
      data-count={count}
      data-highlight={highlight ? 'true' : 'false'}
      style={highlight ? mentionStyle : undefined}
    >
      {count > 0 && (
        <Text as="span" size="L400">
          {millify(count)}
        </Text>
      )}
    </Badge>
  );
}
