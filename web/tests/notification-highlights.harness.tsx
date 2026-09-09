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
  renderMatrixMention,
  makeMentionCustomProps,
} from '../src/app/plugins/react-custom-html-parser';

const roomId = '!test:local';
const mx: any = {
  getUserId: () => '@test:local',
  getUser: () => ({ displayName: 'Test' }),
  getRoom: () => ({ getMember: () => ({ name: 'Test' }) }),
  mxcUrlToHttp: () => 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
};
const store = createStore();
store.set(settingsAtom, {
  ...store.get(settingsAtom),
  notificationSettings: {
    ...store.get(settingsAtom).notificationSettings,
    keywords: ['release', '👩'],
    keywordMatchMode: 'whole_word',
  },
});
const linkifyOpts = {
  ...LINKIFY_OPTS,
  render: factoryRenderLinkifyWithMention((href) =>
    renderMatrixMention(mx, roomId, href, makeMentionCustomProps())
  ),
};
const highlightRegex = /release notes|see https:\/\/example.org\/release/gi;
const parser = getReactCustomHtmlParser(mx, roomId, { linkifyOpts, highlightRegex });
const nestedCodeMarkup =
  '<a href="https://matrix.to/#/@test:local">reference</a> ||release||<br>' +
  '&lt;b&gt;literal&lt;/b&gt; <span data-mx-spoiler="">plain</span> https://example.org release notes Test';
const fixtures = [
  { id: 'inline-code-plain', customBody: `<code>${nestedCodeMarkup}</code>` },
  { id: 'bare-pre-plain', customBody: `<pre>${nestedCodeMarkup}</pre>` },
  { id: 'nested-code-plain', customBody: `<pre><code>${nestedCodeMarkup}</code></pre>` },
  { id: 'family', body: '👩‍👩‍👧‍👦' },
  { id: 'image-boundary', customBody: 're<img src="mxc://local/example" alt=":smile:">lease' },
  { id: 'plain', body: 'Test: release, testament and https://example.org/release?q=1' },
  { id: 'split', customBody: 'A re<b>lease</b> for test<b>ament</b> and Test.' },
  { id: 'pill', customBody: '<a href="https://matrix.to/#/@test:local">Test</a> release' },
  { id: 'spoiler', customBody: '<span data-mx-spoiler="">release</span>' },
  { id: 'code', customBody: '<pre><code class="language-js">const release = "Test";</code></pre>' },
  {
    id: 'code-plain',
    customBody:
      '<pre><code class="language-js">a || b;<br>&lt;span data-mx-spoiler&gt;literal&lt;/span&gt;<br><b>first</b><br>second</code></pre>',
  },
  { id: 'code-pipes', customBody: '<pre><code>||release||</code></pre>' },
  { id: 'plain-pill', body: 'https://matrix.to/#/@test:local' },
  { id: 'search-plain', body: 'Please see the release notes.' },
  { id: 'search-html', customBody: '<p>Please see the re<b>lease</b> notes.</p>' },
  { id: 'search-code', customBody: '<pre><code class="language-js">// release notes</code></pre>' },
  { id: 'search-link', body: 'Please see https://example.org/release' },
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
                  highlightRegex={highlightRegex}
                />
              </section>
            ))}
          </main>
        </NotificationTextProvider>
      </RoomNotificationOverridesProvider>
    </MatrixClientProvider>
  </Provider>
);
