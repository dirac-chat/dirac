import React, { useState } from 'react';
import type { RoomDetails, RoomSummary } from '../../../../backend/protocol.gen';
import { MentionsColumn } from './MentionsColumn';
import { PinsColumn } from './PinsColumn';
import type { Beside } from './besideAddress';
import type { BesideFrameProps } from './BesideFrame';
import type { BesideState } from './useBeside';
import type { UnreadMentions } from './useUnreadMentions';

/** What the lists beside a room have in common. */
export type BesideListProps = Pick<BesideFrameProps, 'page' | 'away' | 'onClose'> & {
  room: RoomSummary;
  direct: boolean;
  /** The message the room is open at. */
  openedAt?: string;
  onOpen: (eventId: string, threadRootId?: string) => void;
};

const NO_PINS: readonly string[] = [];

type BesideColumnProps = {
  room: RoomSummary;
  details?: RoomDetails;
  direct: boolean;
  /** The message the room is open at. */
  eventId?: string;
  canPin: boolean;
  beside: BesideState;
  unread: UnreadMentions;
};

/**
 * The mentions or the pins of the room, beside it or as a page over it. One
 * that made way for a message of it stays below, as it was, until the room
 * is left: the way back shows it at the same place and asks for nothing.
 */
export function BesideColumn({
  room,
  details,
  direct,
  eventId,
  canPin,
  beside,
  unread,
}: BesideColumnProps) {
  // Left for a message; `gone` once the address no longer has it.
  const [left, setLeft] = useState<{ what: Beside; gone?: boolean }>();
  if (left && !beside.what && !left.gone) setLeft({ ...left, gone: true });
  if (left?.gone && beside.what) setLeft(undefined);
  const what = beside.what ?? left?.what;
  if (!what) return null;
  const props: BesideListProps = {
    room,
    direct,
    page: beside.page,
    away: !beside.what,
    openedAt: eventId,
    onClose: beside.close,
    onOpen: (messageId, threadRootId) => {
      if (beside.makesWay) setLeft({ what });
      beside.open(messageId, threadRootId);
    },
  };
  return what === 'mentions' ? (
    <MentionsColumn {...props} unread={unread} />
  ) : (
    <PinsColumn
      {...props}
      pinnedEventIds={details?.pinnedEventIds ?? NO_PINS}
      known={!!details}
      canPin={canPin}
    />
  );
}
