import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { EventEmitter } from 'events';
import { MatrixClient } from 'matrix-js-sdk';
import { useRecentEmoji } from '../src/app/hooks/useRecentEmoji';
import { EmojiUsageKind, normalizeEmojiKey } from '../src/app/plugins/emoji-usage';
import { recordEmojiUsage, startEmojiUsageTracking } from '../src/app/plugins/emoji-usage-store';

// Real store and hook, fake account transport kept offline to exercise reload recovery.
const mx = Object.assign(new EventEmitter(), {
  store: { accountData: new Map() },
  getUserId: () => '@emoji-test:server',
  getHomeserverUrl: () => 'https://server',
  secretStorage: {
    store: async () => {
      throw new Error('offline');
    },
  },
}) as unknown as MatrixClient;
const stop = startEmojiUsageTracking(mx);
window.addEventListener('pagehide', stop);

function Suggestions() {
  const [frozen, setFrozen] = useState(false);
  const reaction = useRecentEmoji(mx, 3, 'reaction', frozen);
  const message = useRecentEmoji(mx, 20, 'message', frozen);
  const keys = (list: typeof reaction) =>
    list.map((emoji) => ('url' in emoji ? emoji.url : normalizeEmojiKey(emoji.unicode))).join(',');
  return (
    <>
      <button id="freeze" onClick={() => setFrozen((previous) => !previous)}>
        {frozen ? 'held' : 'live'}
      </button>
      <div id="reaction">{keys(reaction)}</div>
      <div id="message">{keys(message)}</div>
    </>
  );
}

const emojiUsageTests = {
  add: (kind: EmojiUsageKind, key: string) => {
    const id = crypto.randomUUID();
    recordEmojiUsage(mx, { id, target: id, at: Date.now(), kind, emojis: [{ key }] });
  },
};
declare global {
  interface Window {
    emojiUsageTests: typeof emojiUsageTests;
  }
}
window.emojiUsageTests = emojiUsageTests;
createRoot(document.getElementById('root')!).render(<Suggestions />);
