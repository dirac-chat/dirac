import React, { ComponentProps, useEffect, useRef } from 'react';
import { useAtom } from 'jotai';
import { Icon, Icons, MenuItem, Spinner, Text, color, config } from 'folds';
import { useMarkAsRead } from '../hooks/useMarkAsRead';
import { markAsReadFailure, roomSetKey } from '../utils/markRoomsRead';
import { markingReadAtom } from '../state/markingRead';

type MarkAsReadMenuItemProps = Omit<
  ComponentProps<typeof MenuItem>,
  'onClick' | 'after' | 'children'
> & {
  roomIds: string[];
  requestClose: () => void;
};

/**
 * "Mark as Read" for a list of rooms. The menu stays open until every room
 * is marked, and says so when some could not be; clicking again retries. The
 * operation outlives the menu: opened again meanwhile, the menu shows it
 * running.
 */
export function MarkAsReadMenuItem({ roomIds, requestClose, ...props }: MarkAsReadMenuItemProps) {
  const markAsRead = useMarkAsRead();
  const [operations, setOperations] = useAtom(markingReadAtom);
  const key = roomSetKey(roomIds);
  const operation = operations[key];
  const marking = operation?.running ?? false;

  // The operation this menu saw running ended with every room marked.
  const sawRunning = useRef(marking);
  useEffect(() => {
    if (marking) {
      sawRunning.current = true;
    } else if (sawRunning.current && !operation) {
      sawRunning.current = false;
      requestClose();
    }
  }, [marking, operation, requestClose]);

  const handleClick = async () => {
    if (marking || props.disabled || props['aria-disabled']) return;
    setOperations((all) => ({ ...all, [key]: { running: true } }));
    const failed = await markAsRead(roomIds);
    setOperations((all) => {
      const rest = { ...all };
      delete rest[key];
      if (failed.length === 0) return rest;
      return {
        ...rest,
        [key]: { running: false, error: markAsReadFailure(failed.length, roomIds.length) },
      };
    });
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
      {operation?.error && (
        <Text
          role="alert"
          size="T200"
          style={{ color: color.Critical.Main, padding: `0 ${config.space.S200}` }}
        >
          {operation.error}
        </Text>
      )}
    </>
  );
}
