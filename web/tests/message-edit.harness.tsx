// The inline message editor on the mock backend. The message comes through
// a `timeline` stream as in the room view, and saving runs `timeline.edit`,
// which the suite (`message-edit.browser.mjs`) answers.

import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { MessageEditor } from '../src/app/features/room/message/MessageEditor';
import { CustomEditor, useEditor } from '../src/app/components/editor/Editor';
import { useAccount, useStreamList } from '../src/backend/hooks';
import type { Focus, JsonValue, TimelineItem } from '../src/backend/protocol.gen';
import {
  Deferred,
  MockBackend,
  MockBackendProvider,
  backendError,
  deferred,
  exposeMockBackend,
} from './support/mockBackend';
import { eventItem } from './support/fixtures';

const roomId = '!edits:example.org';
const focus: Focus = { t: 'live' };
const backend = new MockBackend();
const scenario = new URLSearchParams(window.location.search);
const quotedAuthor = '@reader:example.org';
const unloadedReply = scenario.has('unloaded-reply');

// The message being edited, still a local echo: its send is pending.
const echo = eventItem({
  id: 'item-1',
  txnId: 'txn-1',
  sender: backend.account,
  isOwn: true,
  editable: true,
  sendState: { t: 'pending' },
  body: {
    t: 'message',
    eventType: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: 'Original message',
      ...(unloadedReply && { 'm.mentions': { user_ids: [quotedAuthor] } }),
    },
  },
  inReplyTo: unloadedReply ? { eventId: '$quoted', event: { t: 'unavailable' } } : undefined,
});
const timelineParams = { roomId, focus, showHidden: false };
const timeline = backend.list('timeline', timelineParams, [echo]);

type EventTimelineItem = Extract<TimelineItem, { kind: 'event' }>;
const isEvent = (item: TimelineItem): item is EventTimelineItem => item.kind === 'event';

// The item as React last committed it, and how many item objects it has
// committed: a suite waits for a change to reach the editor before it
// checks that the change left the draft alone.
const committed: { item?: EventTimelineItem; objects: number } = { objects: 0 };

const lookup = deferred<JsonValue>();
backend.handle('event.raw', () => lookup.promise);

const saves: Deferred<null>[] = [];
// The event ID of the committed item when each save was sent.
const sentWith: (string | null)[] = [];
backend.handle('timeline.edit', () => {
  const save = deferred<null>();
  saves.push(save);
  sentWith.push(committed.item?.eventId ?? null);
  return save.promise;
});

// `?composer` mounts an empty room composer after the inline editor, as the
// timeline and RoomInput sit in RoomView. Opening an edit re-renders both.
const withComposer = scenario.has('composer');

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
  const account = useAccount();
  const items = useStreamList('timeline', timelineParams, account);
  const item = items.find(isEvent);
  const [open, setOpen] = useState(!withComposer);
  useEffect(() => {
    if (item && item !== committed.item) {
      committed.item = item;
      committed.objects += 1;
    }
  }, [item]);
  useEffect(() => {
    Object.assign(window, {
      messageEditTests: {
        /** The echo reaches the server: the item gets its event ID. */
        acknowledge() {
          const current = timeline.items().find(isEvent);
          if (!current) return;
          const { sendState, ...sent } = current;
          timeline.replace(current.id, { ...sent, eventId: '$original' });
        },
        /** The same item again, as a new object. */
        rerender() {
          const current = timeline.items().find(isEvent);
          if (current) timeline.replace(current.id, { ...current });
        },
        lookups: () => backend.callsOf('event.raw').length,
        releaseLookup: () => lookup.resolve({ sender: quotedAuthor }),
        fail: () => saves.shift()?.reject(backendError('matrix', 'Synthetic send failure')),
        succeed: () => saves.shift()?.resolve(null),
        open: () => setOpen(true),
        snapshot: () => ({ sends: backend.callsOf('timeline.edit'), sentWith, open }),
        committed: () => ({ eventId: committed.item?.eventId ?? null, objects: committed.objects }),
      },
    });
  }, [open]);
  return (
    <>
      {open && item && (
        <MessageEditor roomId={roomId} focus={focus} item={item} onCancel={() => setOpen(false)} />
      )}
      {withComposer && <RoomComposer editing={open} />}
    </>
  );
}

exposeMockBackend(backend);
createRoot(document.getElementById('root')!).render(
  <MockBackendProvider backend={backend}>
    <ScreenSizeProvider value={ScreenSize.Desktop}>
      <Harness />
    </ScreenSizeProvider>
  </MockBackendProvider>
);
