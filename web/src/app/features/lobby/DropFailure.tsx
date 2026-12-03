import React from 'react';
import { color, config, Text } from 'folds';

/** A change dropped in the lobby that failed, and where it was dropped. */
export type DropFailure = {
  /** The item it was dropped after, and the space that item is in. */
  afterId: string;
  parentId: string | undefined;
  message: string;
};

export const isDroppedAfter = (
  failure: DropFailure | undefined,
  item: { roomId: string; parentId?: string }
): failure is DropFailure =>
  !!failure && failure.afterId === item.roomId && failure.parentId === item.parentId;

/** What went wrong, shown right below where the item was dropped. */
export function DropFailureNotice({ failure }: { failure: DropFailure }) {
  return (
    <Text
      data-testid="lobby-error"
      role="alert"
      size="T300"
      style={{ color: color.Critical.Main, padding: `0 ${config.space.S200}` }}
    >
      {failure.message}
    </Text>
  );
}
