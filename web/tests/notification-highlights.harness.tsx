// Message text as the timeline renders it, on the mock backend: the parser
// with a render context built from the `members` stream as `RoomTimeline`
// builds it, and the account's name and keywords marked inside the text.

import React, { useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { RoomNotificationOverridesProvider } from '../src/app/state/hooks/roomNotificationOverrides';
import { makeRoomNotificationOverridesAtom } from '../src/app/state/roomNotificationOverrides';
import { settingsAtom } from '../src/app/state/settings';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { NotificationTextProvider } from '../src/app/components/NotificationText';
import { RenderBody } from '../src/app/components/message/RenderBody';
import {
  LINKIFY_OPTS,
  MessageRenderContext,
  factoryRenderLinkifyWithMention,
  getHtmlParser,
  makeMentionCustomProps,
  renderMention,
} from '../src/app/plugins/react-custom-html-parser';
import { useMemberLookup } from '../src/app/hooks/useMembers';
import type { MediaClient } from '../src/app/utils/media/mediaClient';
import { MockBackend, MockBackendProvider, exposeMockBackend } from './support/mockBackend';
import { member } from './support/fixtures';

const roomId = '!highlights:example.org';
const backend = new MockBackend({ account: '@test:example.org', displayName: 'Test' });
// The account has no name of its own in the room: the global one applies.
backend.keyed('members', { roomId }, [
  member({ userId: '@test:example.org' }),
  member({ userId: '@other:example.org', displayName: 'Other' }),
  member({ userId: '@blocked:example.org', displayName: 'Blocked' }),
]);
backend.value('blockedMentions', {}, { users: ['@blocked:example.org'] });

const store = createStore();
store.set(settingsAtom, {
  ...store.get(settingsAtom),
  notificationSettings: {
    ...store.get(settingsAtom).notificationSettings,
    keywords: ['release', '👩'],
    keywordMatchMode: 'whole_word',
  },
});
const highlightRegex = /release notes|see https:\/\/example.org\/release/gi;
const pixel = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const nestedCodeMarkup =
  '<a href="https://matrix.to/#/@test:example.org">reference</a> ||release||<br>' +
  '&lt;b&gt;literal&lt;/b&gt; <span data-mx-color="#ff0000">plain</span> https://example.org release notes Test';
const fixtures = [
  { id: 'inline-code-plain', customBody: `<code>${nestedCodeMarkup}</code>` },
  { id: 'bare-pre-plain', customBody: `<pre>${nestedCodeMarkup}</pre>` },
  { id: 'nested-code-plain', customBody: `<pre><code>${nestedCodeMarkup}</code></pre>` },
  { id: 'family', body: '👩‍👩‍👧‍👦' },
  {
    id: 'image-boundary',
    customBody: 're<img src="mxc://example.org/example" alt=":smile:">lease',
  },
  { id: 'plain', body: 'Test: release, testament and https://example.org/release?q=1' },
  { id: 'split', customBody: 'A re<b>lease</b> for test<b>ament</b> and Test.' },
  { id: 'pill', customBody: '<a href="https://matrix.to/#/@test:example.org">Test</a> release' },
  { id: 'spoiler', customBody: '<span data-mx-spoiler="">release</span>' },
  { id: 'code', customBody: '<pre><code class="language-js">const release = "Test";</code></pre>' },
  {
    id: 'code-plain',
    customBody:
      '<pre><code class="language-js">a || b;<br>&lt;span data-mx-spoiler&gt;literal&lt;/span&gt;<br><b>first</b><br>second</code></pre>',
  },
  { id: 'code-pipes', customBody: '<pre><code>||release||</code></pre>' },
  { id: 'plain-pill', body: 'https://matrix.to/#/@test:example.org' },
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

const hidden = makeHiddenMediaAtom(backend.account);
const media: MediaClient = {
  getHomeserverUrl: () => window.location.origin,
  getUserId: () => backend.account,
  getAccessToken: () => null,
  mxcUrlToHttp: () => pixel,
};

function Messages() {
  const memberOf = useMemberLookup(roomId);
  const context = useMemo<MessageRenderContext>(
    () => ({
      userId: backend.account,
      room: () => undefined,
      memberName: (userId) => memberOf(userId)?.displayName ?? undefined,
      mediaUrl: () => pixel,
    }),
    [memberOf]
  );
  const linkifyOpts = useMemo(
    () => ({
      ...LINKIFY_OPTS,
      render: factoryRenderLinkifyWithMention((href) =>
        renderMention(context, roomId, href, makeMentionCustomProps())
      ),
    }),
    [context]
  );
  const parser = useMemo(
    () => getHtmlParser(context, roomId, { linkifyOpts, highlightRegex }),
    [context, linkifyOpts]
  );
  return (
    <>
      <NotificationTextProvider roomId={roomId} senderId="@other:example.org">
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
      <NotificationTextProvider roomId={roomId} senderId="@blocked:example.org">
        <section id="blocked-sender" style={{ padding: 16, marginBottom: 12 }}>
          <RenderBody
            body=""
            customBody='<a href="https://matrix.to/#/@test:example.org">Test</a> @room release notes Test'
            htmlReactParserOptions={parser}
            linkifyOpts={linkifyOpts}
            highlightRegex={highlightRegex}
          />
        </section>
      </NotificationTextProvider>
    </>
  );
}

exposeMockBackend(backend);
createRoot(document.getElementById('root')!).render(
  <Provider store={store}>
    <MockBackendProvider backend={backend} media={media}>
      <RoomNotificationOverridesProvider value={makeRoomNotificationOverridesAtom(backend.account)}>
        <HiddenMediaProvider value={hidden}>
          <Messages />
        </HiddenMediaProvider>
      </RoomNotificationOverridesProvider>
    </MockBackendProvider>
  </Provider>
);
