import React, { CSSProperties, HTMLAttributes, Ref } from 'react';
import classNames from 'classnames';
import { Text } from 'folds';
import * as css from './styles.css';

type GroupNameProps = { className?: string; children?: string; ref?: Ref<HTMLLabelElement> };
/** What a group is called, in as many lines as it takes. */
export function GroupName({ className, children, ref }: GroupNameProps) {
  return (
    <Text as="label" size="O400" className={classNames(css.GroupName, className)} ref={ref}>
      {children}
    </Text>
  );
}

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
    <div {...props} data-group-id={id} className={classNames(css.Group, className)}>
      <GroupName>{label}</GroupName>
      <div className={css.GroupItems} style={itemsStyle}>
        {children}
      </div>
    </div>
  );
}
