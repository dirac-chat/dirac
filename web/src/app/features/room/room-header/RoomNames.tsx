import React, { useEffect, useRef } from 'react';
import { Avatar, IconButton, Icon, Icons, Text } from 'folds';
import classNames from 'classnames';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { RoomAvatar, RoomIcon } from '../../../components/room-avatar';
import { RoomTopicViewer } from '../../../components/room-topic-viewer';
import { useMediaUrl } from '../../../hooks/useMediaClient';
import { useSetMobileNavOpen } from '../../../state/mobileNav';
import { chatPerson, roomAvatarMxc } from '../../../state/rooms';
import { OwnDirection } from '../../../styles/Text.css';
import { JoinRule } from '../../../../types/matrix/room';
import { useInRoom } from './useInRoom';
import * as css from '../RoomViewHeader.css';

const PICTURE_PX = 96;

/** What a room is called: by its name, else its address, else its ID. */
export const roomTitle = (room: Pick<RoomSummary, 'roomId' | 'name' | 'canonicalAlias'>): string =>
  room.name || room.canonicalAlias || room.roomId;

/** Leads to the list of rooms, wherever one came from. */
export function BackToRooms() {
  const openRooms = useSetMobileNavOpen();
  return (
    <IconButton type="button" aria-label="Back" onClick={() => openRooms(true)}>
      <Icon src={Icons.ArrowLeft} />
    </IconButton>
  );
}

export function RoomPicture({ room, direct }: { room: RoomSummary; direct: boolean }) {
  const mediaUrl = useMediaUrl();
  const src = mediaUrl(roomAvatarMxc(room, direct), PICTURE_PX);
  const kind = {
    joinRule: (room.joinRule as JoinRule | undefined) ?? JoinRule.Restricted,
    roomType: room.roomType,
  };
  if (!src && !direct) {
    return <RoomIcon className={css.NoPicture} {...kind} size="400" />;
  }
  return (
    <Avatar size="300">
      <RoomAvatar
        roomId={room.roomId}
        src={src}
        alt={roomTitle(room)}
        person={chatPerson(room, direct)}
        renderFallback={() => <RoomIcon {...kind} size="200" filled />}
      />
    </Avatar>
  );
}

/** The line of the topic, which opens all of it. */
function TopicLine({ roomId, name, topic }: { roomId: string; name: string; topic?: string }) {
  const [open, setOpen] = useInRoom<true>(roomId);
  const close = () => setOpen(undefined);

  // Taken away while it was read, its line is no place for the focus any more.
  const read = useRef<string>(undefined);
  useEffect(() => {
    const lost = read.current === roomId && !topic;
    read.current = open && topic ? roomId : undefined;
    if (!lost) return;
    close();
    // The dialog gives it back first, if it can.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const { activeElement } = document;
        if (activeElement && activeElement !== document.body) return;
        document.querySelector<HTMLElement>('[data-room-menu]')?.focus({ preventScroll: true });
      })
    );
  });

  if (!topic) return null;
  return (
    <>
      <Text
        as="button"
        type="button"
        size="T200"
        priority="300"
        dir="auto"
        className={classNames(css.Topic, OwnDirection)}
        onClick={() => setOpen(true)}
        truncate
      >
        {topic}
      </Text>
      <DrawerOrModal
        open={!!open}
        desktopContent
        scope="room-topic"
        label={name}
        requestClose={close}
        focusTrapOptions={{
          clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
          allowOutsideClick: drawerAwareAllowOutsideClick,
        }}
      >
        <RoomTopicViewer name={name} topic={topic} requestClose={close} />
      </DrawerOrModal>
    </>
  );
}

/** The room's name over its topic. */
export function RoomNames({ room }: { room: RoomSummary }) {
  const { roomId, topic } = room;
  const name = roomTitle(room);
  return (
    <div className={css.Names}>
      <Text
        as="h2"
        size={topic ? 'H5' : 'H3'}
        dir="auto"
        className={OwnDirection}
        aria-live="polite"
        aria-atomic
        data-testid="room-title"
        truncate
      >
        {/* A name of another room is another text, not this one changed. */}
        <React.Fragment key={roomId}>{name}</React.Fragment>
      </Text>
      <TopicLine roomId={roomId} name={name} topic={topic} />
    </div>
  );
}
