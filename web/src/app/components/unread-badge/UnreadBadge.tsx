import React, { CSSProperties, ReactNode } from 'react';
import { Box, Badge, toRem, Text } from 'folds';
import { millify } from '../../plugins/millify';
import { diracColor } from '../../../colors.css';

type UnreadBadgeProps = {
  highlight?: boolean;
  count: number;
  /** What the badge says (`unreadWords`), unless what it is on has it in its name. */
  label?: string;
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
export function UnreadBadgeCenter({ children }: { children: ReactNode }) {
  return (
    <Box as="span" style={styles} shrink="No" alignItems="Center" justifyContent="Center">
      {children}
    </Box>
  );
}

/** What an unread mark says, where the mark itself is not always shown. It takes no place. */
export function UnreadWords({ children }: { children: string | undefined }) {
  return children && <span role="img" aria-label={children} />;
}

export function UnreadBadge({ highlight, count, label }: UnreadBadgeProps) {
  return (
    <Badge
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={!label || undefined}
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
