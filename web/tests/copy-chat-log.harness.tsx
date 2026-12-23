// The app's own message rows, for what copying a selection of them gives.
// `?compact` lays them out in the compact layout.

import React, { ReactNode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { OverlayContainerProvider, configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import parse from 'html-react-parser';
import { LightTheme, ThemeContextProvider } from '../src/app/hooks/useTheme';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { Message } from '../src/app/features/room/message/Message';
import { Reactions } from '../src/app/features/room/message/Reactions';
import { MessageLayout } from '../src/app/state/settings';
import {
  EmbeddedReply,
  MessageEditedContent,
  MessageTextBody,
} from '../src/app/components/message';
import { listenForChatLogCopies } from '../src/app/utils/copyChatLog';
import type { EventItem, Focus } from '../src/backend/protocol.gen';
import {
  MockBackend,
  MockBackendProvider,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import { eventItem, textBody } from './support/fixtures';

document.body.classList.add(configClass, varsClass);
const roomId = '!log:example.org';
const focus: Focus = { t: 'live' };
const backend = new MockBackend();
const compact = new URLSearchParams(window.location.search).has('compact');

const message = (id: string, name: string, fields: Partial<EventItem> = {}) =>
  eventItem({
    id,
    eventId: `$${id}`,
    sender: `@${name.toLowerCase()}:example.org`,
    senderProfile: { displayName: name },
    ...fields,
  } as Parameters<typeof eventItem>[0]) as EventItem;

type RowProps = { item: EventItem; collapse?: boolean; reply?: ReactNode; children: ReactNode };
function Row({ item, collapse = false, reply, children }: RowProps) {
  return (
    <Message
      data-item-id={item.id}
      roomId={roomId}
      focus={focus}
      showHidden={false}
      item={item}
      collapse={collapse}
      highlight={false}
      canSendReaction
      messageLayout={compact ? MessageLayout.Compact : MessageLayout.Modern}
      messageSpacing="400"
      onUserClick={() => undefined}
      onUsernameClick={() => undefined}
      onReply={() => undefined}
      onReactionToggle={() => undefined}
      hour24Clock
      dateFormatString="YYYY"
      reply={reply}
      reactions={
        item.reactions.length > 0 && (
          <Reactions
            roomId={roomId}
            item={item}
            canSendReaction
            onReactionToggle={() => undefined}
          />
        )
      }
    >
      <MessageTextBody id={`${item.id}-body`}>{children}</MessageTextBody>
    </Message>
  );
}

const first = message('first', 'Ada', {
  reactions: [
    { key: '🎉', senders: [{ userId: '@bob:example.org', ts: 1 }] },
  ] as unknown as EventItem['reactions'],
});
const second = message('second', 'Ada');
const third = message('third', 'Bob');
const quoted = message('quoted', 'Ada', { body: textBody('It streams fine') });

function Harness() {
  useEffect(listenForChatLogCopies, []);
  return (
    <>
      <Row item={first}>It happens with thinking</Row>
      <Row item={second} collapse>
        {parse('<p>Two   spaces</p>\n<p>and <b>bold</b><br>text</p>')}
        <MessageEditedContent />
      </Row>
      <Row
        item={third}
        reply={
          <EmbeddedReply
            roomId={roomId}
            reply={{
              eventId: '$quoted',
              event: { t: 'ready', event: { ...quoted, local: false, failed: false } },
            }}
          />
        }
      >
        {parse('<pre><code>if x:\n    y()\n</code></pre>')}
        <img alt=":wave:" src="data:," width={16} height={16} /> ok
      </Row>
      <textarea id="composer" aria-label="Composer" defaultValue="typed text" />
    </>
  );
}

exposeMockBackend(backend);
createRoot(document.getElementById('root')!).render(
  <MockBackendProvider backend={backend} media={fixtureMediaClient(backend.account)}>
    <MemoryRouter>
      <ThemeContextProvider value={LightTheme}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <OverlayContainerProvider value={document.body}>
            <Harness />
          </OverlayContainerProvider>
        </ScreenSizeProvider>
      </ThemeContextProvider>
    </MemoryRouter>
  </MockBackendProvider>
);
