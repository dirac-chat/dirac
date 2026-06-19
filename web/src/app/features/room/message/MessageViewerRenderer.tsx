import React, { useCallback } from 'react';
import { useAtom } from 'jotai';

import { messageViewerAtom } from './messageViewer';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { ReactionViewer } from '../reaction-viewer';
import { EventReaders } from '../../../components/event-readers';

/**
 * Single host for the message reactions / read-receipts viewers. Mounted once
 * (in the room timeline), it reads {@link messageViewerAtom} and renders the
 * active viewer as a drawer (mobile) or modal (desktop). Living here — outside
 * any message menu — means opening a viewer can close the menu drawer and still
 * present the viewer, i.e. replace the menu instead of stacking behind it.
 */
export function MessageViewerRenderer() {
  const [viewer, setViewer] = useAtom(messageViewerAtom);
  const close = useCallback(() => setViewer(null), [setViewer]);

  if (!viewer) return null;

  if (viewer.kind === 'reactions') {
    return (
      <DrawerOrModal open requestClose={close} scope="message-reactions">
        <ReactionViewer room={viewer.room} relations={viewer.relations} requestClose={close} />
      </DrawerOrModal>
    );
  }

  return (
    <DrawerOrModal open requestClose={close} scope="message-read-receipts">
      <EventReaders
        room={viewer.room}
        thread={viewer.thread}
        eventId={viewer.eventId}
        requestClose={close}
      />
    </DrawerOrModal>
  );
}
