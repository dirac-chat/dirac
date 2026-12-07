import React, { ComponentProps } from 'react';
import { Icon, Icons, MenuItem, Text } from 'folds';
import { useMarkRoomsAsRead } from '../hooks/useMarkRoomsAsRead';
import { markAsReadFromMenu } from '../utils/markRoomsRead';

type MarkAsReadMenuItemProps = Omit<
  ComponentProps<typeof MenuItem>,
  'onClick' | 'after' | 'children'
> & {
  roomIds: string[];
  requestClose: () => void;
  /** What the item marks, when that is not plain from where it is. */
  label?: string;
};

export function MarkAsReadMenuItem({
  roomIds,
  requestClose,
  label = 'Mark as Read',
  ...props
}: MarkAsReadMenuItemProps) {
  const markRoomsAsRead = useMarkRoomsAsRead();
  const disabled =
    !!props.disabled || props['aria-disabled'] === true || props['aria-disabled'] === 'true';

  return (
    <MenuItem
      {...props}
      onClick={() => markAsReadFromMenu(disabled, requestClose, () => markRoomsAsRead(roomIds))}
      after={<Icon size="100" src={Icons.CheckTwice} />}
    >
      <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
        {label}
      </Text>
    </MenuItem>
  );
}
