import React from 'react';
import { Room } from 'matrix-js-sdk';

import { Drawer } from '../../../components/drawer/Drawer';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { mobileOrTablet } from '../../../utils/user-agent';
import { MessageEditor } from './MessageEditor';

type MessageEditRendererProps = {
  room: Room;
  editId?: string;
  imagePackRooms?: Room[];
  onCancel: () => void;
};

/**
 * Hosts the mobile message editor as a bottom-sheet drawer, mounted once in the
 * room timeline (outside any `Message`).
 *
 * Editing inside the `Message` subtree left the editor inert on touch: the
 * drawer portals to `<body>`, but React routes its synthetic events through the
 * React parent, so every tap/focus still bubbled through `Message`'s long-press,
 * context-menu and layout handlers and got swallowed. Rendering here — the same
 * way the reactions / read-receipts viewers are hosted — keeps the editor clear
 * of those handlers. Desktop keeps the classic inline editor in `Message`.
 */
export function MessageEditRenderer({
  room,
  editId,
  imagePackRooms,
  onCancel,
}: MessageEditRendererProps) {
  const screenSize = useScreenSizeContext();
  const useDrawer = screenSize === ScreenSize.Mobile || mobileOrTablet();

  if (!useDrawer || !editId) return null;

  const mEvent = room.findEventById(editId);
  if (!mEvent) return null;

  return (
    <Drawer open requestClose={onCancel} scope="message-edit" label="Edit message">
      <MessageEditor
        roomId={room.roomId}
        room={room}
        mEvent={mEvent}
        imagePackRooms={imagePackRooms}
        onCancel={onCancel}
      />
    </Drawer>
  );
}
