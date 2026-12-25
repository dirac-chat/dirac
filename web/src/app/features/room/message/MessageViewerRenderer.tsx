import React, { ReactNode, useCallback, useContext, useState } from 'react';
import { useAtom } from 'jotai';

import {
  createMessageViewerAtom,
  MessageViewerContext,
  useMessageViewerAtom,
  ViewedTimelineContext,
} from './messageViewer';
import { TimelineParams } from '../../../../backend/protocol.gen';
import { useAccount, useStreamList } from '../../../../backend/hooks';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { ReactionViewer, ReactionViewerProps } from '../reaction-viewer';
import { EventReaders } from '../../../components/event-readers';
import { TextViewer } from '../../../components/text-viewer';
import { MessageDeleteViewer } from './MessageDeleteViewer';
import { MessageReportViewer } from './MessageReportViewer';
import { MessageSourceViewer } from './MessageSourceViewer';
import { MessageEmojisViewer } from './MessageEmojisViewer';

// A menu can open a viewer after it closes. Keep that update in its own timeline.
export function MessageViewerProvider({
  timeline,
  children,
}: {
  timeline: TimelineParams;
  children: ReactNode;
}) {
  const [viewer] = useState(createMessageViewerAtom);
  return (
    <ViewedTimelineContext.Provider value={timeline}>
      <MessageViewerContext.Provider value={viewer}>{children}</MessageViewerContext.Provider>
    </ViewedTimelineContext.Provider>
  );
}

/** The reactions of a message, followed in its timeline while they are shown. */
function FollowedReactions({
  timeline,
  item,
  ...props
}: ReactionViewerProps & { timeline: TimelineParams }) {
  const items = useStreamList('timeline', timeline, useAccount());
  const found = items.find((entry) => entry.kind === 'event' && entry.id === item.id);
  // What it last was, should the timeline be read anew meanwhile.
  const [last, setLast] = useState(item);
  if (found?.kind === 'event' && found !== last) setLast(found);
  return <ReactionViewer item={found?.kind === 'event' ? found : last} {...props} />;
}

/**
 * Single host for the message reactions / read-receipts viewers. Mounted once
 * in the room timeline, it renders the active viewer as a drawer on mobile
 * or a modal on desktop. The viewer stays mounted while its message menu closes.
 */
export function MessageViewerRenderer() {
  const [viewer, setViewer] = useAtom(useMessageViewerAtom());
  const close = useCallback(() => setViewer(null), [setViewer]);
  const timeline = useContext(ViewedTimelineContext);

  if (!viewer) return null;

  if (viewer.kind === 'emojis') {
    return (
      <DrawerOrModal
        open
        requestClose={close}
        scope="message-emojis"
        label={viewer.sticker ? 'Sticker' : 'Emojis'}
        drawerMaxWidth={480}
        modalFlexHeight
      >
        <MessageEmojisViewer
          emojis={viewer.emojis}
          sticker={viewer.sticker}
          adds={viewer.sticker}
          roomId={viewer.roomId}
          requestClose={close}
        />
      </DrawerOrModal>
    );
  }

  if (viewer.kind === 'reactions') {
    const shown = {
      roomId: viewer.roomId,
      item: viewer.item,
      initialKey: viewer.initialKey,
      requestClose: close,
    };
    return (
      <DrawerOrModal
        open
        requestClose={close}
        scope="message-reactions"
        label="Reactions"
        forceDrawer={viewer.touch}
        drawerMaxWidth={480}
      >
        {timeline ? (
          <FollowedReactions timeline={timeline} {...shown} />
        ) : (
          <ReactionViewer {...shown} />
        )}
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
        <MessageSourceViewer roomId={viewer.roomId} item={viewer.item} requestClose={close} />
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
      <DrawerOrModal open requestClose={close} scope="message-select-text" label="Select Text">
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
      <DrawerOrModal
        open
        requestClose={close}
        scope="message-delete"
        label="Delete Message"
        modalFlexHeight
      >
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
    <DrawerOrModal open requestClose={close} scope="message-read-receipts" label="Seen by">
      <EventReaders
        roomId={viewer.roomId}
        focus={viewer.focus}
        item={viewer.item}
        requestClose={close}
      />
    </DrawerOrModal>
  );
}
