import React, { ComponentProps, useState } from 'react';
import { Icon, Icons, MenuItem, Spinner, Text, color, config } from 'folds';
import { useMarkAsRead } from '../hooks/useMarkAsRead';
import { markAsReadFailure } from '../utils/markRoomsRead';

type MarkAsReadMenuItemProps = Omit<
  ComponentProps<typeof MenuItem>,
  'onClick' | 'after' | 'children'
> & {
  roomIds: string[];
  requestClose: () => void;
};

/**
 * "Mark as Read" for a list of rooms. The menu stays open until every room
 * is marked, and says so when some could not be; clicking again retries.
 */
export function MarkAsReadMenuItem({ roomIds, requestClose, ...props }: MarkAsReadMenuItemProps) {
  const markAsRead = useMarkAsRead();
  const [marking, setMarking] = useState(false);
  const [error, setError] = useState<string>();

  const handleClick = async () => {
    if (marking || props.disabled || props['aria-disabled']) return;
    setMarking(true);
    setError(undefined);
    const failed = await markAsRead(roomIds);
    setMarking(false);
    if (failed.length === 0) {
      requestClose();
      return;
    }
    setError(markAsReadFailure(failed.length, roomIds.length));
  };

  return (
    <>
      <MenuItem
        {...props}
        onClick={handleClick}
        after={
          marking ? (
            <Spinner size="100" variant="Secondary" />
          ) : (
            <Icon size="100" src={Icons.CheckTwice} />
          )
        }
      >
        <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
          Mark as Read
        </Text>
      </MenuItem>
      {error && (
        <Text
          role="alert"
          size="T200"
          style={{ color: color.Critical.Main, padding: `0 ${config.space.S200}` }}
        >
          {error}
        </Text>
      )}
    </>
  );
}
