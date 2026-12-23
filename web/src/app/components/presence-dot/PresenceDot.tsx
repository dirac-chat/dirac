import React, { ReactNode } from 'react';
import classNames from 'classnames';
import { Text, Tooltip, TooltipProvider } from 'folds';
import { Presence, usePresenceLabel } from '../../hooks/useUserPresence';
import * as css from './PresenceDot.css';

type PresenceDotProps = {
  presence: Presence;
  size: keyof typeof css.Size;
  /** The surface the picture lies on. */
  behind: keyof typeof css.Behind;
};

/** Whether a person is there: a colored dot, in words on hovering and for screen readers. */
export function PresenceDot({ presence, size, behind }: PresenceDotProps) {
  const word = usePresenceLabel()[presence];
  return (
    <TooltipProvider
      position="Top"
      offset={4}
      tooltip={
        <Tooltip>
          <Text size="T200">{word}</Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <span
          ref={triggerRef}
          role="img"
          aria-label={word}
          data-presence={presence}
          className={classNames(css.Dot, css.Size[size], css.Behind[behind], css.Shown[presence])}
        />
      )}
    </TooltipProvider>
  );
}

/** A picture with the dot in its corner; without one where nothing is known. */
export function WithPresence({
  presence,
  children,
  ...dot
}: Omit<PresenceDotProps, 'presence'> & { presence: Presence | undefined; children: ReactNode }) {
  return (
    <span className={css.Frame}>
      {children}
      {presence && <PresenceDot presence={presence} {...dot} />}
    </span>
  );
}
