// Code in messages, as the timeline renders them, and in the text viewer, on
// the mock backend. The suite says what to show.

import React, { useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Provider, createStore } from 'jotai';
import { configClass, varsClass } from 'folds';
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import { RoomNotificationOverridesProvider } from '../src/app/state/hooks/roomNotificationOverrides';
import { makeRoomNotificationOverridesAtom } from '../src/app/state/roomNotificationOverrides';
import { NotificationTextProvider } from '../src/app/components/NotificationText';
import { RenderBody } from '../src/app/components/message/RenderBody';
import { TextViewer } from '../src/app/components/text-viewer';
import {
  LINKIFY_OPTS,
  MessageRenderContext,
  getHtmlParser,
} from '../src/app/plugins/react-custom-html-parser';
import { MockBackend, MockBackendProvider, exposeMockBackend } from './support/mockBackend';
import { member } from './support/fixtures';
import '../src/index.css';

type Shown = { id: string; html: string };
type Shows = {
  messages?: Shown[];
  /** What a search looks for in them. */
  search?: string;
  file?: { name: string; text: string; langName: string };
};

declare global {
  interface Window {
    codeBlocks: {
      /** Shows it, and returns how long that took, before the page is painted. */
      show(what: Shows): number;
      theme(name: 'light' | 'dark'): void;
    };
  }
}

const roomId = '!code:example.org';
const backend = new MockBackend({ account: '@test:example.org', displayName: 'Test' });
backend.keyed('members', { roomId }, [
  member({ userId: '@test:example.org' }),
  member({ userId: '@other:example.org', displayName: 'Other' }),
]);
backend.value('blockedMentions', {}, { users: [] });

const context: MessageRenderContext = {
  userId: backend.account,
  room: () => undefined,
  memberName: () => undefined,
  mediaUrl: () => null,
};

function Page({ messages = [], search, file }: Shows) {
  const highlightRegex = useMemo(() => (search ? new RegExp(search, 'gi') : undefined), [search]);
  const parser = useMemo(
    () => getHtmlParser(context, roomId, { linkifyOpts: LINKIFY_OPTS, highlightRegex }),
    [highlightRegex]
  );
  if (file) {
    return (
      <div style={{ height: '100vh' }}>
        <TextViewer {...file} requestClose={() => undefined} />
      </div>
    );
  }
  return (
    <NotificationTextProvider roomId={roomId} senderId="@other:example.org">
      <main id="timeline" style={{ height: '100vh', overflowY: 'auto', padding: 16 }}>
        {messages.map(({ id, html }) => (
          <section key={id} id={id} style={{ padding: '8px 0' }}>
            <RenderBody
              body=""
              customBody={html}
              htmlReactParserOptions={parser}
              linkifyOpts={LINKIFY_OPTS}
              highlightRegex={highlightRegex}
            />
          </section>
        ))}
      </main>
    </NotificationTextProvider>
  );
}

const store = createStore();
const root = createRoot(document.getElementById('root')!);
const draw = (what: Shows) =>
  root.render(
    <Provider store={store}>
      <MockBackendProvider backend={backend}>
        <RoomNotificationOverridesProvider
          value={makeRoomNotificationOverridesAtom(backend.account)}
        >
          <Page {...what} />
        </RoomNotificationOverridesProvider>
      </MockBackendProvider>
    </Provider>
  );

const theme = (name: 'light' | 'dark') => {
  const { classList } = document.documentElement;
  classList.toggle('light-theme', name === 'light');
  classList.toggle('dark-theme', name === 'dark');
};
document.body.classList.add(configClass, varsClass);
theme('dark');
exposeMockBackend(backend);
draw({});
window.codeBlocks = {
  show: (what) => {
    const start = performance.now();
    flushSync(() => draw(what));
    // With the layout the frame needs.
    document.body.getBoundingClientRect();
    return performance.now() - start;
  },
  theme,
};
