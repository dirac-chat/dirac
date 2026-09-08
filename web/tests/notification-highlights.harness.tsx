import React from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { MatrixClientProvider } from '../src/app/hooks/useMatrixClient';
import { RoomNotificationOverridesProvider } from '../src/app/state/hooks/roomNotificationOverrides';
import { makeRoomNotificationOverridesAtom } from '../src/app/state/roomNotificationOverrides';
import { settingsAtom } from '../src/app/state/settings';
import { NotificationTextProvider } from '../src/app/components/NotificationText';
import { RenderBody } from '../src/app/components/message/RenderBody';
import {
  getReactCustomHtmlParser,
  LINKIFY_OPTS,
  factoryRenderLinkifyWithMention,
} from '../src/app/plugins/react-custom-html-parser';

const roomId = '!test:local';
const mx: any = {
  getUserId: () => '@test:local',
  getUser: () => ({ displayName: 'Test' }),
  getRoom: () => ({ getMember: () => ({ name: 'Test' }) }),
};
const store = createStore();
store.set(settingsAtom, {
  ...store.get(settingsAtom),
  notificationSettings: {
    ...store.get(settingsAtom).notificationSettings,
    keywords: ['release'],
    keywordMatchMode: 'whole_word',
  },
});
const linkifyOpts = { ...LINKIFY_OPTS, render: factoryRenderLinkifyWithMention(mx, roomId) };
const parser = getReactCustomHtmlParser(mx, roomId, { linkifyOpts });
const fixtures = [
  { id: 'plain', body: 'Test: release, testament and https://example.org/release?q=1' },
  { id: 'split', customBody: 'A re<b>lease</b> for test<b>ament</b> and Test.' },
  { id: 'pill', customBody: '<a href="https://matrix.to/#/@test:local">Test</a> release' },
  { id: 'spoiler', customBody: '<span data-mx-spoiler="">release</span>' },
  { id: 'code', customBody: '<pre><code class="language-js">const release = "Test";</code></pre>' },
  {
    id: 'attributes',
    customBody: '<a href="https://example.org/release" title="release">Open link</a>',
  },
  { id: 'reply', customBody: '<mx-reply><blockquote>release</blockquote></mx-reply>Nothing new.' },
];
createRoot(document.getElementById('root')!).render(
  <Provider store={store}>
    <MatrixClientProvider value={mx}>
      <RoomNotificationOverridesProvider value={makeRoomNotificationOverridesAtom('@test:local')}>
        <NotificationTextProvider roomId={roomId} senderId="@other:local">
          <main style={{ padding: 32, maxWidth: 800, font: '16px sans-serif' }}>
            {fixtures.map(({ id, body, customBody }) => (
              <section
                key={id}
                id={id}
                style={{ padding: 16, marginBottom: 12, background: 'rgba(220,160,20,.1)' }}
              >
                <RenderBody
                  body={body ?? ''}
                  customBody={customBody}
                  htmlReactParserOptions={parser}
                  linkifyOpts={linkifyOpts}
                />
              </section>
            ))}
          </main>
        </NotificationTextProvider>
      </RoomNotificationOverridesProvider>
    </MatrixClientProvider>
  </Provider>
);
