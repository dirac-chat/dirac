import React, { useId } from 'react';
import { toRem } from 'folds';
import * as css from './DiracMark.css';

// The mark on its 24-unit grid: a disc, and a ring over its upper right edge
// that is cut out of the disc where the two cross.
const DISC = 'M3.5 13.9a7.6 7.6 0 1 0 15.2 0a7.6 7.6 0 1 0 -15.2 0Z';
const RING =
  'M9.7 7.9a5.4 5.4 0 1 0 10.8 0a5.4 5.4 0 1 0 -10.8 0ZM11.2 7.9a3.9 3.9 0 1 0 7.8 0a3.9 3.9 0 1 0 -7.8 0Z';

type DiracMarkProps = {
  size: number;
  label: string;
};

/** The app's logo. The body takes the theme's ink, the ring the accent. */
export function DiracMark({ size, label }: DiracMarkProps) {
  const id = `dirac-mark-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <svg
      className={css.DiracMark}
      role="img"
      aria-label={label}
      width={toRem(size)}
      height={toRem(size)}
      viewBox="0 0 24 24"
    >
      <mask id={`${id}-body`} maskUnits="userSpaceOnUse" x="-1" y="-1" width="26" height="26">
        <rect x="-1" y="-1" width="26" height="26" fill="#fff" />
        <path d={RING} fill="#000" fillRule="evenodd" />
      </mask>
      <mask id={`${id}-ring`} maskUnits="userSpaceOnUse" x="-1" y="-1" width="26" height="26">
        <rect x="-1" y="-1" width="26" height="26" fill="#fff" />
        <path d={DISC} fill="#000" />
      </mask>
      <path d={DISC} fill="currentColor" mask={`url(#${id}-body)`} />
      <path
        d={RING}
        style={{ fill: 'var(--dirac-accent)' }}
        fillRule="evenodd"
        mask={`url(#${id}-ring)`}
      />
    </svg>
  );
}
