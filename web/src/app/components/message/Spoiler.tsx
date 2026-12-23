import React, { CSSProperties, ReactNode, SyntheticEvent, useState } from 'react';
import classNames from 'classnames';
import { onEnterOrSpace } from '../../utils/keyboard';
import { spoilerName } from '../../utils/spoilers';
import * as css from '../../styles/CustomHtml.css';

type SpoilerProps = {
  /** Why it is one, in the sender's words. */
  reason?: string;
  /** What it has room for beside words in a line. */
  holds?: 'picture' | 'blocks';
  /** The look its sender gave what is in it. */
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
};

/**
 * A part of a message that shows once it is pressed. Until then its place is
 * all that is seen of it, whatever is in it, and a screen reader says that it
 * is there and why.
 */
export function Spoiler({ reason, holds, className, style, children }: SpoilerProps) {
  const [open, setOpen] = useState(false);
  const show = (evt: SyntheticEvent) => {
    // Nor does it open the link it stands in.
    evt.preventDefault();
    evt.stopPropagation();
    setOpen(true);
  };
  const closed = {
    role: 'button',
    'aria-expanded': false,
    'aria-label': spoilerName(reason),
    onClick: show,
    onKeyDown: onEnterOrSpace(show),
  };
  return (
    <span
      data-mx-spoiler={reason ?? ''}
      className={css.Spoiler({ closed: !open, holds })}
      // Open, it keeps the focus it was opened with.
      tabIndex={open ? -1 : 0}
      {...(open ? undefined : closed)}
    >
      <span className={classNames(className, !open && css.SpoilerClosed)} style={style}>
        {children}
      </span>
    </span>
  );
}

/** A spoiler in a line that stands for a message: it opens with the message. */
export function ClosedSpoiler({ reason, children }: Pick<SpoilerProps, 'reason' | 'children'>) {
  return (
    <span
      data-mx-spoiler={reason ?? ''}
      className={css.Spoiler()}
      role="img"
      aria-label={spoilerName(reason)}
      title={reason || undefined}
    >
      <span className={css.SpoilerClosed}>{children}</span>
    </span>
  );
}
