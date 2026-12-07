import React, { ReactNode, useCallback, useState } from 'react';
import { useAtom } from 'jotai';

import {
  createMessageViewerAtom,
  MessageViewerContext,
  useMessageViewerAtom,
} from './messageViewer';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { ReactionViewer } from '../reaction-viewer';
import { EventReaders } from '../../../components/event-readers';
import { TextViewer } from '../../../components/text-viewer';
import { MessageDeleteViewer } from './MessageDeleteViewer';
import { MessageReportViewer } from './MessageReportViewer';
import { Drawer } from '../../../components/drawer/Drawer';
import { MessageEmojisViewer } from './MessageEmojisViewer';

// A menu can open a viewer after it closes. Keep that update in its own timeline.
export function MessageViewerProvider({ children }: { children: ReactNode }) {
  const [viewer] = useState(createMessageViewerAtom);
  return <MessageViewerContext.Provider value={viewer}>{children}</MessageViewerContext.Provider>;
}

/**
 * Single host for the message reactions / read-receipts viewers. Mounted once
 * in the room timeline, it renders the active viewer as a drawer on mobile
 * or a modal on desktop. The viewer stays mounted while its message menu closes.
 */
export function MessageViewerRenderer() {
  const [viewer, setViewer] = useAtom(useMessageViewerAtom());
  const close = useCallback(() => setViewer(null), [setViewer]);

  if (!viewer) return null;

  if (viewer.kind === 'emojis') {
    return (
      <Drawer open requestClose={close} scope="message-emojis" label="Emojis" maxWidth={480}>
        <MessageEmojisViewer emojis={viewer.emojis} roomId={viewer.roomId} requestClose={close} />
      </Drawer>
    );
  }

  if (viewer.kind === 'reactions') {
    return (
      <DrawerOrModal
        open
        requestClose={close}
        scope="message-reactions"
        label="Reactions"
        forceDrawer={viewer.touch}
        drawerMaxWidth={480}
      >
        <ReactionViewer
          roomId={viewer.roomId}
          item={viewer.item}
          initialKey={viewer.initialKey}
          requestClose={close}
        />
      </DrawerOrModal>
    );
  }

  if (viewer.kind === 'source') {
    return (
      <DrawerOrModal
        open
        requestClose={close}
        scope="message-source"
        mobilePresentation="fullscreen"
        modalSize="500"
        label="Source Code"
      >
        <TextViewer
          data-vaul-no-drag
          name="Source Code"
          text={viewer.text}
          langName="json"
          requestClose={close}
        />
      </DrawerOrModal>
    );
  }

  if (viewer.kind === 'report') {
    return (
      <DrawerOrModal open requestClose={close} scope="message-report" dialog label="Report Message">
        <MessageReportViewer roomId={viewer.roomId} eventId={viewer.eventId} requestClose={close} />
      </DrawerOrModal>
    );
  }

  if (viewer.kind === 'selectText') {
    return (
      <DrawerOrModal open requestClose={close} scope="message-select-text">
        {/* data-vaul-no-drag: a touch-drag inside the text box is the user
            selecting a snippet, not dragging the sheet. Without it vaul would
            hijack the gesture to drag/dismiss the drawer. Drag-to-close still
            works from the grab handle, and the overlay tap / back button close. */}
        <TextViewer
          data-vaul-no-drag
          name="Select Text"
          text={viewer.text}
          langName="text"
          requestClose={close}
        />
      </DrawerOrModal>
    );
  }

  if (viewer.kind === 'delete') {
    return (
      <DrawerOrModal open requestClose={close} scope="message-delete" modalFlexHeight>
        <MessageDeleteViewer
          roomId={viewer.roomId}
          focus={viewer.focus}
          showHidden={viewer.showHidden}
          itemId={viewer.itemId}
          requestClose={close}
        />
      </DrawerOrModal>
    );
  }

  return (
    <DrawerOrModal open requestClose={close} scope="message-read-receipts">
      <EventReaders
        roomId={viewer.roomId}
        focus={viewer.focus}
        item={viewer.item}
        requestClose={close}
      />
    </DrawerOrModal>
  );
}
