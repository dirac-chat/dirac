import React, { RefObject, useEffect, useState } from 'react';
import classNames from 'classnames';
import { as } from 'folds';
import { observeIntersection } from '../../utils/media/packMediaVisibility';
import * as css from './style.css';

type ScrollTopContainerProps = {
  scrollRef?: RefObject<HTMLElement | null>;
  /** The top: any part of it in the scroller's sight counts. */
  anchorRef: RefObject<HTMLElement | null>;
  /** Told at the start and at each change; keep its identity stable. */
  onVisibilityChange?: (onTop: boolean) => void;
};
/** Shows its children over a scroller that is not at its top. */
export const ScrollTopContainer = as<'div', ScrollTopContainerProps>(
  (
    {
      as: AsScrollTopContainer = 'div',
      scrollRef,
      anchorRef,
      onVisibilityChange,
      className,
      ...props
    },
    ref
  ) => {
    const [onTop, setOnTop] = useState<boolean>();

    useEffect(() => {
      const anchor = anchorRef.current;
      return anchor ? observeIntersection(scrollRef?.current ?? null, anchor, setOnTop) : undefined;
    }, [scrollRef, anchorRef]);

    useEffect(() => {
      if (onTop !== undefined) onVisibilityChange?.(onTop);
    }, [onTop, onVisibilityChange]);

    if (onTop !== false) return null;
    return (
      <AsScrollTopContainer
        className={classNames(css.scrollTopContainer, className)}
        {...props}
        ref={ref}
      />
    );
  }
);
