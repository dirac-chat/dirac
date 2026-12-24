import React from 'react';
import classNames from 'classnames';
import { Text } from 'folds';
import { idHalves } from './idHalves';
import * as css from './IdBeside.css';

/**
 * The user ID in small letters beside a name that does not tell by itself who
 * it is. Where there is too little room its middle is left out, never the end
 * with the homeserver.
 */
export function IdBeside({ userId, className }: { userId: string; className?: string }) {
  const [start, end] = idHalves(userId);
  return (
    <Text
      as="span"
      size="T200"
      priority="300"
      dir="ltr"
      className={classNames(css.IdBeside, className)}
      title={userId}
      data-id-beside={userId}
    >
      <span className={css.Start}>{start}</span>
      <span className={css.End}>{end}</span>
    </Text>
  );
}
