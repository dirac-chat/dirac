import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { EventStatus, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { MatrixClientProvider } from '../src/app/hooks/useMatrixClient';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { MessageEditor } from '../src/app/features/room/message/MessageEditor';
import { getMessageEditKey } from '../src/app/features/room/message/sendMessageEdit';
import { CustomEditor, useEditor } from '../src/app/components/editor/Editor';

const roomId = '!room:test';
const initial = new MatrixEvent({
  event_id: `~${roomId}:original`,
  room_id: roomId,
  sender: '@me:test',
  type: 'm.room.message',
  content: { msgtype: 'm.text', body: 'Original message' },
});
initial.setTxnId('original');
initial.setStatus(EventStatus.SENDING);
const sends: unknown[] = [];
let rejectSend: (error: Error) => void;
let resolveSend: (value: { event_id: string }) => void;
const room = {
  roomId,
  getTimelineForEvent: () => undefined,
  findEventById: () => undefined,
} as unknown as Room;
const mx = {
  getUserId: () => '@me:test',
  getHomeserverUrl: () => 'https://test',
  store: { accountData: new Map() },
  makeTxnId: () => 'edit',
  sendMessage: (_roomId: string, content: unknown) => {
    sends.push(content);
    return new Promise((resolve, reject) => {
      resolveSend = resolve;
      rejectSend = reject;
    });
  },
} as unknown as MatrixClient;

// `?composer` mounts an empty room composer after the inline editor, as the
// timeline and RoomInput sit in RoomView. Opening an edit re-renders both.
const withComposer = new URLSearchParams(window.location.search).has('composer');

function RoomComposer({ editing }: { editing: boolean }) {
  const editor = useEditor();
  return (
    <CustomEditor
      editableName="RoomInput"
      editor={editor}
      placeholder={editing ? 'Editing a message...' : 'Send a message...'}
      focusOnInlineVoidTap={!editing}
    />
  );
}

function Harness() {
  const [event, setEvent] = useState(initial);
  const [open, setOpen] = useState(!withComposer);
  useEffect(() => {
    Object.assign(window, {
      messageEditTests: {
        acknowledge() {
          initial.setStatus(EventStatus.SENT);
          initial.replaceLocalEventId('$original');
          setEvent(
            new MatrixEvent({
              ...initial.event,
              unsigned: { transaction_id: 'original' },
            })
          );
        },
        rerender() {
          setEvent(new MatrixEvent({ ...event.event }));
        },
        fail: () => rejectSend(new Error('Synthetic send failure')),
        succeed: () => resolveSend({ event_id: '$edit' }),
        open: () => setOpen(true),
        snapshot: () => ({ sends, open }),
      },
    });
  }, [event, open]);
  return (
    <MatrixClientProvider value={mx}>
      <ScreenSizeProvider value={ScreenSize.Desktop}>
        {open && (
          <MessageEditor
            key={getMessageEditKey(event)}
            roomId={roomId}
            room={room}
            mEvent={event}
            onCancel={() => setOpen(false)}
          />
        )}
        {withComposer && <RoomComposer editing={open} />}
      </ScreenSizeProvider>
    </MatrixClientProvider>
  );
}

createRoot(document.getElementById('root')!).render(<Harness />);
