import React from 'react';
import classNames from 'classnames';
import { as } from 'folds';
import * as css from './TypingIndicator.css';

type TypingIndicatorProps = {
  size?: '300' | '400';
  /** The dots stand still: many of them at once would be restless. */
  disableAnimation?: boolean;
};

/** Three dots for somebody who is writing. */
export const TypingIndicator = as<'div', TypingIndicatorProps>(
  ({ as: Element = 'div', size = '400', disableAnimation, className, ...props }, ref) => (
    <Element className={classNames(css.Row, css.Dots[size], className)} {...props} ref={ref}>
      {css.Moving.map((moving) => (
        <span key={moving} className={classNames(css.Dot, !disableAnimation && moving)} />
      ))}
    </Element>
  )
);
