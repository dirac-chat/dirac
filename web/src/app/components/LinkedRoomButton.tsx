import React, { ComponentProps, ReactNode } from 'react';
import { Button, Spinner, Text } from 'folds';
import type { LinkedRoom } from '../hooks/useLinkedRoom';

type LinkedRoomButtonProps = Omit<ComponentProps<typeof Button>, 'before' | 'after' | 'onClick'> & {
  room: LinkedRoom;
  /** What it says of a room to join, and of one that is joined. */
  words: { join: ReactNode; open: ReactNode };
  /** The wheel that turns while it joins, before the words or after them. */
  wheel: { size: '50' | '100'; at: 'before' | 'after' };
};

/** Joins or opens a linked room. It keeps the focus while it joins, and takes no press then. */
export function LinkedRoomButton({ room, words, wheel, ...props }: LinkedRoomButtonProps) {
  const { joined, joining, go } = room;
  return (
    <Button
      type="button"
      {...props}
      aria-disabled={joining || undefined}
      aria-busy={joining || undefined}
      {...(joining && {
        [wheel.at]: <Spinner size={wheel.size} variant={props.variant} fill={props.fill} />,
      })}
      onClick={joining ? undefined : go}
    >
      <Text as="span" size="B300">
        {joined ? words.open : words.join}
      </Text>
    </Button>
  );
}
