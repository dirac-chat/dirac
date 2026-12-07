import React, { useMemo, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { useHover } from 'react-aria';
import { ToolbarReactions, createFlag } from '../src/app/features/room/message/ToolbarReactions';
import { useQuickReactions, useRecentEmoji } from '../src/app/hooks/useRecentEmoji';
import type { RecentEmojiList } from '../src/app/hooks/useRecentEmoji';
import type { EmojiUse, RecentEmoji } from '../src/backend/protocol.gen';
import { MockBackend, MockBackendProvider, exposeMockBackend } from './support/mockBackend';

// The recent emoji the backend learned for the account, as the `recentEmoji`
// stream sends them, and the hook every surface reads them through.
const backend = new MockBackend({ account: '@me:example.org' });
const recent = backend.value('recentEmoji', {}, { reaction: [{ key: '🐙' }], message: [] });
exposeMockBackend(backend);

const keys = (list: RecentEmojiList) =>
  list
    .map((emoji) => ('url' in emoji ? `${emoji.shortcode}=${emoji.url}` : emoji.unicode))
    .join(',');

/** A message row as the timeline has it: its toolbar's reactions hold still while the pointer is on the row. */
function Row() {
  const pointerOn = useMemo(createFlag, []);
  const { hoverProps } = useHover({ onHoverChange: pointerOn.set });
  return (
    <div id="row" {...hoverProps} style={{ padding: 40, margin: 40, border: '1px solid' }}>
      a message
      <div id="toolbar">
        <ToolbarReactions pointerOn={pointerOn} held={false} onReaction={() => undefined} />
      </div>
    </div>
  );
}

// The row comes once the toolbar step starts, when the list holds no custom
// emoji: their pictures need a media client this page does not have.
const rowShown = createFlag();

function Suggestions() {
  const withRow = useSyncExternalStore(rowShown.subscribe, rowShown.get);
  const [frozen, setFrozen] = useState(false);
  const reaction = useRecentEmoji(3, 'reaction', frozen);
  const message = useRecentEmoji(20, 'message', frozen);
  const firstQuickReactions = useQuickReactions(true);
  return (
    <>
      <button type="button" id="freeze" onClick={() => setFrozen((previous) => !previous)}>
        {frozen ? 'held' : 'live'}
      </button>
      <div id="reaction">{keys(reaction)}</div>
      <div id="message">{keys(message)}</div>
      <div id="first-quick-reactions">{keys(firstQuickReactions)}</div>
      {withRow && <Row />}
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
  /** Shows a message row with its toolbar's reactions. */
  showRow: () => rowShown.set(true),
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
