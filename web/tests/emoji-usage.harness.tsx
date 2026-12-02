import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useRecentEmoji } from '../src/app/hooks/useRecentEmoji';
import type { RecentEmojiList } from '../src/app/hooks/useRecentEmoji';
import type { EmojiUse, RecentEmoji } from '../src/backend/protocol.gen';
import { MockBackend, MockBackendProvider, exposeMockBackend } from './support/mockBackend';

// The recent emoji the backend learned for the account, as the `recentEmoji`
// stream sends them, and the hook every surface reads them through.
const backend = new MockBackend({ account: '@me:example.org' });
const recent = backend.value('recentEmoji', {}, { reaction: [], message: [] });
exposeMockBackend(backend);

const keys = (list: RecentEmojiList) =>
  list
    .map((emoji) => ('url' in emoji ? `${emoji.shortcode}=${emoji.url}` : emoji.unicode))
    .join(',');

function Suggestions() {
  const [frozen, setFrozen] = useState(false);
  const reaction = useRecentEmoji(3, 'reaction', frozen);
  const message = useRecentEmoji(20, 'message', frozen);
  return (
    <>
      <button type="button" id="freeze" onClick={() => setFrozen((previous) => !previous)}>
        {frozen ? 'held' : 'live'}
      </button>
      <div id="reaction">{keys(reaction)}</div>
      <div id="message">{keys(message)}</div>
    </>
  );
}

const uses = (list: string[]): EmojiUse[] =>
  list.map((key) => {
    const [shortcode, mxc] = key.split('=');
    return mxc ? { key: mxc, shortcode } : { key };
  });

const emojiUsageTests = {
  /** What the backend lists now, by context: emoji, or `shortcode=mxc://…`. */
  set: (reaction: string[], message: string[]) => {
    const value: RecentEmoji = { reaction: uses(reaction), message: uses(message) };
    recent.set(value);
  },
};
declare global {
  interface Window {
    emojiUsageTests: typeof emojiUsageTests;
  }
}
window.emojiUsageTests = emojiUsageTests;
createRoot(document.getElementById('root')!).render(
  <MockBackendProvider backend={backend}>
    <Suggestions />
  </MockBackendProvider>
);
