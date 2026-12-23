import React, { ReactNode } from 'react';
import { Badge, Text } from 'folds';
import { millify } from '../../plugins/millify';
import * as css from './UnreadBadge.css';

/** The place of an unread mark at the end of a row. */
export function UnreadBadgeCenter({ children }: { children: ReactNode }) {
  return <span className={css.Center}>{children}</span>;
}

/**
 * What an unread mark says, for a row whose mark can be out of sight. A label,
 * not text: it is not copied or found with the name beside it.
 */
export function UnreadWords({ children }: { children?: string }) {
  return children ? <span role="img" aria-label={children} /> : null;
}

type UnreadBadgeProps = {
  /** Something of it is for the user: a mention, a direct chat, an invite. */
  highlight?: boolean;
  /** Without one, the mark is a dot. */
  count: number;
  /** What it says in words, unless what it stands on does. */
  label?: string;
};

export function UnreadBadge({ highlight, count, label }: UnreadBadgeProps) {
  return (
    <Badge
      className={highlight ? css.Highlight : undefined}
      variant="Secondary"
      fill="Solid"
      radii="Pill"
      size={count > 0 ? '400' : '200'}
      role={label && 'img'}
      aria-label={label}
      aria-hidden={!label || undefined}
      data-testid="unread-badge"
      data-count={count}
      data-highlight={!!highlight}
    >
      {count > 0 && (
        <Text as="span" size="L400">
          {millify(count)}
        </Text>
      )}
    </Badge>
  );
}
