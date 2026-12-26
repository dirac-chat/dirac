// The inline message editor on the mock backend. The message comes through
// a `timeline` stream as in the room view, and saving runs `timeline.edit`,
// which the suite (`message-edit.browser.mjs`) answers. `?touch` mounts the
// room composer instead, which edits the message in place on a phone.
// `?pick` mounts the room composer with an older sent message before the
// echo, and opens the editor on what the up arrow picks there; `&media`
// adds a picture still on its way after the echo.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { OverlayContainerProvider } from 'folds';
import { LightTheme, ThemeContextProvider } from '../src/app/hooks/useTheme';
import { MediaConfigProvider } from '../src/app/hooks/useMediaConfig';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { MessageEditor } from '../src/app/features/room/message/MessageEditor';
import { CustomEditor, useEditor } from '../src/app/components/editor/Editor';
import { RoomInput } from '../src/app/features/room/RoomInput';
import { useEditNewestOnUp } from '../src/app/features/room/editNewestOnUp';
import { useAccount, useStreamList } from '../src/backend/hooks';
import type {
  Edited,
  EventItem,
  Focus,
  JsonValue,
  TimelineItem,
} from '../src/backend/protocol.gen';
import {
  Deferred,
  MockBackend,
  MockBackendProvider,
  backendError,
  deferred,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import { eventItem, roomDetails, roomSummary } from './support/fixtures';

const roomId = '!edits:example.org';
const focus: Focus = { t: 'live' };
const backend = new MockBackend();
const scenario = new URLSearchParams(window.location.search);
const quotedAuthor = '@reader:example.org';
const unloadedReply = scenario.has('unloaded-reply');
const sent = scenario.has('sent');

// Most cases start editing while the original message is still a local echo.
const echo = eventItem({
  id: 'item-1',
  txnId: 'txn-1',
  eventId: sent ? '$original' : undefined,
  sender: backend.account,
  isOwn: true,
  editable: true,
  sendState: sent ? undefined : { t: 'pending', since: 1 },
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
const pick = scenario.has('pick');
const older = eventItem({
  id: 'item-0',
  eventId: '$older',
  sender: backend.account,
  isOwn: true,
  editable: true,
  body: {
    t: 'message',
    eventType: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Older message' },
  },
});
const uploading = eventItem({
  id: 'item-2',
  txnId: 'txn-2',
  sender: backend.account,
  isOwn: true,
  editable: true,
  sendState: { t: 'pending', since: 1 },
  body: {
    t: 'message',
    eventType: 'm.room.message',
    content: { msgtype: 'm.image', body: 'cat.png', url: 'mxc://send-queue.localhost/cat' },
  },
});
const timelineParams = { roomId, focus, showHidden: true };
const timeline = backend.list(
  'timeline',
  timelineParams,
  pick ? [older, echo, ...(scenario.has('media') ? [uploading] : [])] : [echo]
);

type EventTimelineItem = Extract<TimelineItem, { kind: 'event' }>;
const isEvent = (item: TimelineItem): item is EventTimelineItem => item.kind === 'event';
/** The message the cases edit, as the timeline has it now. */
const isEdited = (item: TimelineItem): item is EventTimelineItem =>
  isEvent(item) && item.id === echo.id;

// The item as React last committed it, and how many item objects it has
// committed: a suite waits for a change to reach the editor before it
// checks that the change left the draft alone.
const committed: { item?: EventTimelineItem; objects: number } = { objects: 0 };

const lookup = deferred<JsonValue>();
backend.handle('event.raw', () => lookup.promise);

const saves: Deferred<Edited>[] = [];
// The event ID of the committed item when each save was sent.
const sentWith: (string | null)[] = [];
backend.handle('timeline.edit', () => {
  const save = deferred<Edited>();
  saves.push(save);
  sentWith.push(committed.item?.eventId ?? null);
  return save.promise;
});
// Cancel while a save runs asks the backend to stop that save.
backend.handle('timeline.cancelEdit', async () => null);
// The room composer gets an encrypted room ready for a message as the user
// writes; this room is not one the mock backend prepares.
backend.handle('room.prepareToEncrypt', async () => false);
backend.handle('room.setTyping', async () => null);

// `?composer` mounts an empty room composer after the inline editor, as the
// timeline and RoomInput sit in RoomView. Opening an edit re-renders both.
const withComposer = scenario.has('composer');
// The composer hides a reply to someone the account ignores: nobody is.
backend.value('accountData', { type: 'm.ignored_user_list' }, null);
// Who spoke lately, which orders the suggestions for a mention: nobody.
backend.value('mentionRecency', { roomId }, []);
backend.value('replacedPeople', { roomId }, []);
// `?touch` mounts the composer of a phone (the suite gives the page a phone's
// user agent), editing the message in place.
const touch = scenario.has('touch');
if (touch) {
  backend.value('room', { roomId }, roomDetails(roomSummary({ roomId, name: 'Edits' })));
  backend.keyed('members', { roomId }, []);
  backend.keyed('roomState', { roomId, type: 'in.cinny.room.power_level_tags' }, []);
  backend.value('accountData', { type: 'm.direct' }, null);
}

function TouchComposer({ item }: { item: EventTimelineItem }) {
  const editor = useEditor();
  const dropZone = useRef<HTMLDivElement>(null);
  const [editItem, setEditItem] = useState<EventItem | undefined>(item);
  return (
    <MemoryRouter>
      <ThemeContextProvider value={LightTheme}>
        <MediaConfigProvider value={{ 'm.upload.size': 50_000_000 }}>
          <OverlayContainerProvider value={document.body}>
            <div ref={dropZone}>
              <RoomInput
                editor={editor}
                fileDropContainerRef={dropZone}
                roomName="Edits"
                roomId={roomId}
                direct={false}
                showHidden={timelineParams.showHidden}
                canSend
                editItem={editItem}
                editScope={JSON.stringify([roomId, focus, undefined])}
                onEdit={setEditItem}
              />
            </div>
          </OverlayContainerProvider>
        </MediaConfigProvider>
      </ThemeContextProvider>
    </MemoryRouter>
  );
}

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

/** The room composer, whose up arrow opens the newest message it can edit. */
function PickComposer({
  items,
  onEdit,
}: {
  items: () => readonly TimelineItem[];
  onEdit: (item: EventItem) => void;
}) {
  const editor = useEditor();
  useEditNewestOnUp(editor, items, onEdit);
  return (
    <CustomEditor
      editableName="RoomInput"
      editor={editor}
      placeholder="Send a message..."
      focusOnInlineVoidTap
    />
  );
}

function Harness() {
  const account = useAccount();
  const items = useStreamList('timeline', timelineParams, account);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const currentItems = useCallback(() => itemsRef.current, []);
  const [pickedId, setPickedId] = useState<string>();
  const picked = items.find((entry) => isEvent(entry) && entry.id === pickedId);
  const item = items.find(isEdited);
  const [open, setOpen] = useState(!withComposer && !touch && !pick);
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
          const current = timeline.items().find(isEdited);
          if (!current) return;
          const { sendState, ...sent } = current;
          timeline.replace(current.id, { ...sent, eventId: '$original' });
        },
        /** The same item again, as a new object. */
        rerender() {
          const current = timeline.items().find(isEdited);
          if (current) timeline.replace(current.id, { ...current });
        },
        lookups: () => backend.callsOf('event.raw').length,
        releaseLookup: () => lookup.resolve({ sender: quotedAuthor }),
        fail: () => saves.shift()?.reject(backendError('matrix', 'Synthetic send failure')),
        succeed: () => saves.shift()?.resolve({ eventId: '$saved-edit' }),
        /** The answer of a save the backend stopped on Cancel. */
        stop: () => saves.shift()?.reject(backendError('cancelled', 'The edit was canceled')),
        open: () => setOpen(true),
        snapshot: () => ({
          sends: backend.callsOf('timeline.edit'),
          cancels: backend.callsOf('timeline.cancelEdit'),
          sentWith,
          open,
          pickedId,
        }),
        committed: () => ({ eventId: committed.item?.eventId ?? null, objects: committed.objects }),
      },
    });
  }, [open, pickedId]);
  return (
    <>
      {open && item && (
        <MessageEditor
          roomId={roomId}
          focus={focus}
          showHidden={timelineParams.showHidden}
          item={item}
          onCancel={() => setOpen(false)}
        />
      )}
      {pick && picked?.kind === 'event' && (
        <MessageEditor
          roomId={roomId}
          focus={focus}
          showHidden={timelineParams.showHidden}
          item={picked}
          onCancel={() => setPickedId(undefined)}
        />
      )}
      {pick && <PickComposer items={currentItems} onEdit={(edited) => setPickedId(edited.id)} />}
      {withComposer && <RoomComposer editing={open} />}
      {touch && item && <TouchComposer item={item} />}
    </>
  );
}

exposeMockBackend(backend);
createRoot(document.getElementById('root')!).render(
  <MockBackendProvider backend={backend} media={fixtureMediaClient(backend.account)}>
    <ScreenSizeProvider value={ScreenSize.Desktop}>
      <Harness />
    </ScreenSizeProvider>
  </MockBackendProvider>
);
