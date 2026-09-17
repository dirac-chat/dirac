import React, { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { Relations } from 'matrix-js-sdk/lib/models/relations';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '@fontsource/inter/variable.css';
import '../src/index.css';
import { Reaction } from '../src/app/components/message/Reaction';
import { CustomEmoji } from '../src/app/components/message/CustomEmoji';
import { MatrixClientProvider } from '../src/app/hooks/useMatrixClient';
import { SpecVersionsProvider } from '../src/app/hooks/useSpecVersions';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { ReactionViewer } from '../src/app/features/room/reaction-viewer/ReactionViewer';
import { DrawerOrModal } from '../src/app/components/drawer/DrawerOrModal';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { DarkTheme } from '../src/app/hooks/useTheme';
import { Drawer } from '../src/app/components/drawer/Drawer';
import { MessageEmojisItem } from '../src/app/features/room/message/MessageEmojisItem';
import { MessageViewerRenderer } from '../src/app/features/room/message/MessageViewerRenderer';
import { getMessageEmojis } from '../src/app/features/room/message/messageEmojis';
import { useLongPress } from '../src/app/hooks/useLongPress';

const roomId = '!preview:test';
const mx = createClient({ baseUrl: 'https://example.invalid', userId: '@me:test' });
const room = new Room(roomId, mx, '@me:test');
const relations = new Relations('m.annotation', 'm.reaction', mx);
const sampleEvents = ['🐸', '🐸', '❤️'].map(
  (key, index) =>
    new MatrixEvent({
      event_id: `$reaction${index}`,
      room_id: roomId,
      sender: `@person${index}:test`,
      type: 'm.reaction',
      content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$message', key } },
    })
);
const relationsReady = Promise.all(sampleEvents.map((event) => relations.addEvent(event)));
const hidden = makeHiddenMediaAtom('@preview:test');
const store = createStore();
store.set(hidden, { type: 'HIDE', key: `room:${roomId}` });
document.documentElement.classList.add(configClass, varsClass, ...DarkTheme.classNames);
document.body.style.backgroundColor = '#191919';
document.body.style.color = '#eee';
const message = new MatrixEvent({
  event_id: '$emoji-message',
  room_id: roomId,
  sender: '@me:test',
  type: 'm.room.message',
  content: {
    msgtype: 'm.text',
    body: ':test_emoji: :second: :test_emoji: 🐸',
    format: 'org.matrix.custom.html',
    formatted_body:
      '<mx-reply><img data-mx-emoticon src="mxc://example.invalid/quoted" alt=":quoted:"></mx-reply>' +
      '<img data-mx-emoticon src="mxc://example.invalid/test" alt=":test_emoji:">' +
      '<img data-mx-emoticon src="mxc://example.invalid/second" title=":second:">' +
      '<img data-mx-emoticon src="mxc://example.invalid/test" alt=":test_emoji:">🐸' +
      '<img src="mxc://example.invalid/attachment" alt=":not_an_emoji:">' +
      '<img data-mx-emoticon src="https://example.invalid/external" alt=":external:">',
  },
});
const delay = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
function sendTouch(target: Element, type: string, x = 20, count = 1) {
  const touches =
    type === 'touchend' || type === 'touchcancel'
      ? []
      : Array.from({ length: count }, (_, identifier) => ({
          identifier,
          target,
          clientX: x,
          clientY: 20,
        }));
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: touches });
  target.dispatchEvent(event);
}

function Harness() {
  const [result, setResult] = useState('Ready');
  const [mounted, setMounted] = useState(true);
  const [taps, setTaps] = useState(0);
  const [previews, setPreviews] = useState(0);
  const [viewer, setViewer] = useState<'modal' | 'drawer'>();
  const ancestorTouches = useRef(0);
  const [messageMenu, setMessageMenu] = useState(false);
  const messageHold = useLongPress(useCallback(() => setMessageMenu(true), []));
  const assert = (condition: boolean, description: string) => {
    if (!condition) throw new Error(description);
  };
  const run = async () => {
    try {
      setResult('Running');
      const extracted = getMessageEmojis(room, message);
      assert(
        extracted.length === 2 &&
          extracted[0].shortcode === 'test_emoji' &&
          extracted[1].shortcode === 'second',
        'Only unique body custom emojis should be collected, excluding replies and normal images'
      );
      const reaction = document.querySelector('[data-reaction-test]') as HTMLElement;
      const clicks = () => Number(document.querySelector('[data-taps]')?.textContent);
      const holds = () => Number(document.querySelector('[data-holds]')?.textContent);
      const initialClicks = clicks();
      const initialHolds = holds();
      sendTouch(reaction, 'touchstart');
      sendTouch(reaction, 'touchend');
      reaction.click();
      await delay(550);
      assert(
        clicks() === initialClicks + 1 && holds() === initialHolds,
        'A short tap should only react'
      );
      sendTouch(reaction, 'touchstart');
      await delay(550);
      sendTouch(reaction, 'touchend');
      reaction.click();
      await delay(20);
      assert(
        holds() === initialHolds + 1 && clicks() === initialClicks + 1,
        'A hold must not also react'
      );
      sendTouch(reaction, 'touchstart');
      sendTouch(reaction, 'touchmove', 45);
      sendTouch(reaction, 'touchend');
      reaction.click();
      await delay(550);
      assert(
        holds() === initialHolds + 1 && clicks() === initialClicks + 1,
        'Scrolling must cancel preview and click'
      );
      sendTouch(reaction, 'touchstart');
      sendTouch(reaction, 'touchcancel');
      await delay(550);
      assert(holds() === initialHolds + 1, 'Cancelled touches must not preview');
      reaction.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' })
      );
      reaction.click();
      await delay(20);
      assert(clicks() === initialClicks + 2, 'Mouse clicks must work after touch');
      sendTouch(reaction, 'touchstart');
      setMounted(false);
      await delay(550);
      assert(holds() === initialHolds + 1, 'Unmount must cancel the hold timer');

      const emoji = document.querySelector('[data-custom-test] > span') as HTMLElement;
      sendTouch(emoji, 'touchstart');
      sendTouch(emoji, 'touchend');
      emoji.click();
      await delay(550);
      assert(!document.querySelector('[role="dialog"]'), 'Custom emoji tap must not open a drawer');
      sendTouch(emoji, 'touchstart');
      sendTouch(emoji, 'touchmove', 45);
      sendTouch(emoji, 'touchend');
      await delay(550);
      assert(
        !document.querySelector('[role="dialog"]'),
        'Scrolling over custom emoji must not preview'
      );
      sendTouch(emoji, 'touchstart');
      await delay(600);
      sendTouch(emoji, 'touchend');
      emoji.click();
      await delay(50);
      const menuItem = Array.from(document.querySelectorAll('button')).find(
        (button) => button.textContent === 'View emojis'
      );
      assert(!!menuItem, 'Holding a body emoji must reach the message menu');
      assert(ancestorTouches.current > 0, 'Body emoji touches must propagate');
      menuItem?.click();
      await delay(600);
      assert(
        document.querySelectorAll('[role="dialog"]').length === 1,
        'Emoji viewer must replace the menu'
      );
      assert(
        document.querySelector('[role="dialog"]')?.textContent?.includes(':test_emoji:') === true &&
          document.querySelector('[role="dialog"]')?.textContent?.includes(':second:') === true,
        'The emoji drawer must show each shortcode'
      );
      (document.querySelector('[aria-label="Close emojis"]') as HTMLElement).click();
      await delay(400);
      assert(!document.querySelector('[role="dialog"]'), 'Emoji drawer must close');
      setResult(
        'PASS: reaction tap, hold, scroll, cancel, mouse recovery, cleanup; body emoji tap/scroll, message long-press menu, View emojis drawer, shortcode extraction, deduplication and dismissal.'
      );
    } catch (error) {
      setResult(`FAIL: ${String(error)}`);
    }
  };
  return (
    <main style={{ padding: 24 }}>
      <button
        type="button"
        onClick={async () => {
          await relationsReady;
          setViewer('modal');
        }}
      >
        Inspect desktop modal
      </button>
      <button
        type="button"
        onClick={async () => {
          await relationsReady;
          setViewer('drawer');
        }}
      >
        Inspect touch drawer
      </button>
      {viewer && (
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <DrawerOrModal
            open
            requestClose={() => setViewer(undefined)}
            forceDrawer={viewer === 'drawer'}
            drawerMaxWidth={480}
            scope="preview-test"
            label="Reactions"
          >
            <ReactionViewer
              room={room}
              relations={relations}
              requestClose={() => setViewer(undefined)}
            />
          </DrawerOrModal>
        </ScreenSizeProvider>
      )}
      <button type="button" onClick={run} disabled={result !== 'Ready'}>
        Run interaction checks
      </button>
      <button type="button" onClick={() => setMessageMenu(true)}>
        Inspect message menu
      </button>
      <p role="status">{result}</p>
      <p>
        Taps: <span data-taps>{taps}</span>; previews: <span data-holds>{previews}</span>
      </p>
      <div
        onTouchStart={() => {
          ancestorTouches.current += 1;
        }}
      >
        {mounted && (
          <Reaction
            data-reaction-test
            reaction="🐸"
            count={2}
            onClick={() => setTaps((v) => v + 1)}
            onInspect={() => setPreviews((v) => v + 1)}
          />
        )}
        <div data-custom-test {...messageHold}>
          <CustomEmoji mxc="mxc://example.invalid/test" roomId={roomId} alt="test_emoji" />
        </div>
      </div>
      {messageMenu && (
        <Drawer
          open
          requestClose={() => setMessageMenu(false)}
          scope="test-message-menu"
          label="Message menu"
        >
          <MessageEmojisItem room={room} mEvent={message} onClose={() => setMessageMenu(false)} />
        </Drawer>
      )}
      <ScreenSizeProvider value={ScreenSize.Desktop}>
        <MessageViewerRenderer />
      </ScreenSizeProvider>
    </main>
  );
}
const container = document.getElementById('root');
if (!container) throw new Error('Missing test root');
createRoot(container).render(
  <Provider store={store}>
    <MatrixClientProvider value={mx}>
      <SpecVersionsProvider value={{ versions: ['v1.11'] }}>
        <HiddenMediaProvider value={hidden}>
          <Harness />
        </HiddenMediaProvider>
      </SpecVersionsProvider>
    </MatrixClientProvider>
  </Provider>
);
