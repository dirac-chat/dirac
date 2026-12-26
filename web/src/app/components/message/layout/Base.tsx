import React from 'react';
import classNames from 'classnames';
import { Text, as } from 'folds';
import * as css from './layout.css';

type MessageBaseProps = {
  /** The room above it. */
  space?: keyof typeof css.Space;
  /** Belongs to what stands above it, without any room between. */
  collapse?: boolean;
  /** The same, but only right after another one that says so too. */
  autoCollapse?: boolean;
  /** Pulses, as something just jumped to. */
  highlight?: boolean;
  /** Something of it is open. */
  selected?: boolean;
  /** It speaks to the one who reads it. */
  mention?: boolean;
};

/** One entry of a timeline: the room it takes and the marks it bears. */
export const MessageBase = as<'div', MessageBaseProps>(
  (
    {
      as: Base = 'div',
      className,
      space = '400',
      collapse,
      autoCollapse,
      highlight,
      selected,
      mention,
      ...props
    },
    ref
  ) => (
    <Base
      data-mention={mention ? 'true' : undefined}
      {...props}
      className={classNames(
        css.Entry,
        css.Space[space],
        autoCollapse && css.AutoCollapse,
        collapse && css.Collapsed,
        mention && css.Mentioned,
        selected && css.Selected,
        highlight && css.Highlighted,
        className
      )}
      ref={ref}
    />
  )
);

/** Holds the picture of who wrote a message. */
export const AvatarBase = as<'span'>(({ as: Base = 'span', className, ...props }, ref) => (
  <Base className={classNames(css.AvatarBase, className)} {...props} ref={ref} />
));

/** A name over a message, cut where there is no more room; pressed as a button. */
export const Username = as<'span'>(({ as: Base = 'span', className, ...props }, ref) => (
  <Base className={classNames(css.Username, className)} {...props} ref={ref} />
));

export const UsernameBold = as<'b'>(({ as: Base = 'b', className, ...props }, ref) => (
  <Base className={classNames(css.UsernameBold, className)} {...props} ref={ref} />
));

type MessageTextBodyProps = {
  /** Keeps its line breaks and blanks. */
  preWrap?: boolean;
  /** Nothing but emoji, shown large. */
  jumboEmoji?: boolean;
  emote?: boolean;
  notice?: boolean;
};

/** The words of a message. */
export const MessageTextBody = as<'div', MessageTextBodyProps>(
  ({ as: Base = 'div', className, preWrap, jumboEmoji, emote, notice, ...props }, ref) => (
    <Text
      as={Base}
      size="T400"
      priority={notice ? '300' : '400'}
      data-message-text
      className={classNames(css.Words({ preWrap, jumboEmoji, emote }), className)}
      {...props}
      ref={ref}
    />
  )
);
