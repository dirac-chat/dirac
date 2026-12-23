import React, { CSSProperties, HTMLAttributes } from 'react';
import classNames from 'classnames';
import { Text } from 'folds';
import * as css from './styles.css';

type EmojiGroupProps = HTMLAttributes<HTMLDivElement> & {
  id: string;
  label: string;
  /** Holds the place of the items that are not drawn. */
  itemsStyle?: CSSProperties;
};
/** A group of items with its name over them. */
export function EmojiGroup({
  id,
  label,
  itemsStyle,
  className,
  children,
  ...props
}: EmojiGroupProps) {
  return (
    <div
      {...props}
      data-group-id={id}
      role="group"
      aria-label={label}
      className={classNames(css.Group, className)}
    >
      <Text as="label" size="O400" truncate className={css.GroupName}>
        {label}
      </Text>
      <div className={css.GroupItems} style={itemsStyle}>
        {children}
      </div>
    </div>
  );
}
