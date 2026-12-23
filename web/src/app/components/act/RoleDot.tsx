import React from 'react';
import * as css from './act.css';

/** The color of a role, before its name. */
export function RoleDot({ of }: { of?: string }) {
  return of ? <span className={css.RoleDot} style={{ backgroundColor: of }} /> : null;
}
