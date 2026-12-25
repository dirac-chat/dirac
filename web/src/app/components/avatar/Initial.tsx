import React from 'react';
import { nameInitials } from '../../utils/common';
import * as css from './Initial.css';

/**
 * The first letter of `name`, in place of a picture inside an `Avatar`: as
 * large a part of the square at every size.
 */
export function Initial({ name }: { name: string }) {
  return (
    <span className={css.Square}>
      <span className={css.Letter}>{nameInitials(name)}</span>
    </span>
  );
}
