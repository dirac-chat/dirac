import React, { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { Icon, Icons, MenuItem, configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '@fontsource/inter/variable.css';
import '../src/index.css';
import { Reaction } from '../src/app/components/message/Reaction';
import { CustomEmoji } from '../src/app/components/message/CustomEmoji';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { ReactionViewer } from '../src/app/features/room/reaction-viewer/ReactionViewer';
import { DrawerOrModal } from '../src/app/components/drawer/DrawerOrModal';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { DarkTheme } from '../src/app/hooks/useTheme';
import { Drawer } from '../src/app/components/drawer/Drawer';
import { Act } from '../src/app/components/act';
import { MessageEmojisItem } from '../src/app/features/room/message/MessageEmojisItem';
import { MessageViewerRenderer } from '../src/app/features/room/message/MessageViewerRenderer';
import { getMessageEmojis } from '../src/app/features/room/message/messageEmojis';
import { useLongPress } from '../src/app/hooks/useLongPress';
import { AccountDataEvent } from '../src/types/matrix/accountData';
import type { EventItem } from '../src/backend/protocol.gen';
import {
  MockBackend,
  MockBackendProvider,
  exposeMockBackend,
  fixtureMediaClient,
} from './support/mockBackend';
import { eventItem, member, textBody } from './support/fixtures';

/** With `?phone` the page has a phone's layout, whatever its width. */
const size = new URLSearchParams(window.location.search).has('phone')
  ? ScreenSize.Mobile
  : ScreenSize.Desktop;
const roomId = '!preview:example.org';
const backend = new MockBackend({ account: '@me:example.org' });
const person = (index: number) => `@person${index}:example.org`;
backend.keyed(
  'members',
  { roomId },
  [0, 1, 2].map((index) => member({ userId: person(index), displayName: `Person ${index}` }))
);
backend.value('accountData', { type: AccountDataEvent.PoniesUserEmotes }, null);
exposeMockBackend(backend);
// The message the reactions are on, as the reaction viewer gets it.
const reacted = eventItem({
  id: 'item-reacted',
  eventId: '$message',
  sender: backend.account,
  body: textBody('Reacted message'),
  reactions: [
    {
      key: '🐸',
      senders: [0, 1].map((index) => ({
        userId: person(index),
        ts: 1_700_000_000_000,
        pending: false,
      })),
    },
    { key: '❤️', senders: [{ userId: person(2), ts: 1_700_000_000_000, pending: false }] },
  ],
}) as EventItem;
const hidden = makeHiddenMediaAtom(backend.account);
const store = createStore();
store.set(hidden, { type: 'HIDE', key: `room:${roomId}` });
document.documentElement.classList.add(configClass, varsClass, DarkTheme.id);
document.body.style.backgroundColor = '#191919';
document.body.style.color = '#eee';
const message = eventItem({
  id: 'item-emoji',
  eventId: '$emoji-message',
  sender: backend.account,
  body: textBody(':test_emoji: :second: :test_emoji: 🐸', {
    format: 'org.matrix.custom.html',
    formatted_body:
      '<mx-reply><img data-mx-emoticon src="mxc://example.invalid/quoted" alt=":quoted:"></mx-reply>' +
      '<img data-mx-emoticon src="mxc://example.invalid/test" alt=":test_emoji:">' +
      '<img data-mx-emoticon src="mxc://example.invalid/second" title=":second:">' +
      '<img data-mx-emoticon src="mxc://example.invalid/test" alt=":test_emoji:">🐸' +
      '<img src="mxc://example.invalid/attachment" alt=":not_an_emoji:">' +
      '<img data-mx-emoticon src="https://example.invalid/external" alt=":external:">',
  }),
}) as EventItem;
const delay = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
/** A touch on `target`, `x` pixels from its left edge. */
function sendTouch(target: Element, type: string, x = 4, count = 1) {
  const rect = target.getBoundingClientRect();
  const touches =
    type === 'touchend' || type === 'touchcancel'
      ? []
      : Array.from({ length: count }, (_, identifier) => ({
          identifier,
          target,
          clientX: rect.left + x,
          clientY: rect.top + rect.height / 2,
        }));
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: touches });
  target.dispatchEvent(event);
}

// A click as a finger or a mouse makes it. `element.click()` stands for the
// keyboard (detail 0), which activates even after a canceled touch.
const pointerClick = (pointerType: 'touch' | 'mouse') =>
  new PointerEvent('click', { bubbles: true, cancelable: true, detail: 1, pointerType });

function Harness() {
  const [result, setResult] = useState('Ready');
  const [mounted, setMounted] = useState(true);
  const [taps, setTaps] = useState(0);
  const [previews, setPreviews] = useState(0);
  const [viewer, setViewer] = useState<'modal' | 'drawer'>();
  const ancestorTouches = useRef(0);
  const [messageMenu, setMessageMenu] = useState(false);
  const [heights, setHeights] = useState(false);
  const messageHold = useLongPress(useCallback(() => setMessageMenu(true), []));
  const assert = (condition: boolean, description: string) => {
    if (!condition) throw new Error(description);
  };
  const run = async () => {
    try {
      setResult('Running');
      const extracted = getMessageEmojis(message);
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
      reaction.dispatchEvent(pointerClick('touch'));
      await delay(550);
      assert(
        clicks() === initialClicks + 1 && holds() === initialHolds,
        'A short tap should only react'
      );
      sendTouch(reaction, 'touchstart');
      await delay(550);
      sendTouch(reaction, 'touchend');
      reaction.dispatchEvent(pointerClick('touch'));
      await delay(20);
      assert(
        holds() === initialHolds + 1 && clicks() === initialClicks + 1,
        'A hold must not also react'
      );
      sendTouch(reaction, 'touchstart');
      sendTouch(reaction, 'touchmove', 29);
      sendTouch(reaction, 'touchend');
      reaction.dispatchEvent(pointerClick('touch'));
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
      reaction.dispatchEvent(pointerClick('mouse'));
      await delay(20);
      assert(clicks() === initialClicks + 2, 'Mouse clicks must work after touch');
      sendTouch(reaction, 'touchstart');
      setMounted(false);
      await delay(550);
      assert(holds() === initialHolds + 1, 'Unmount must cancel the hold timer');

      const emoji = document.querySelector('[data-custom-test] > span') as HTMLElement;
      sendTouch(emoji, 'touchstart');
      sendTouch(emoji, 'touchend');
      emoji.dispatchEvent(pointerClick('touch'));
      await delay(550);
      assert(!document.querySelector('[role="dialog"]'), 'Custom emoji tap must not open a drawer');
      sendTouch(emoji, 'touchstart');
      sendTouch(emoji, 'touchmove', 29);
      sendTouch(emoji, 'touchend');
      await delay(550);
      assert(
        !document.querySelector('[role="dialog"]'),
        'Scrolling over custom emoji must not preview'
      );
      sendTouch(emoji, 'touchstart');
      await delay(600);
      sendTouch(emoji, 'touchend');
      emoji.dispatchEvent(pointerClick('touch'));
      await delay(50);
      const menuItem = Array.from(document.querySelectorAll('button')).find(
        (button) => button.textContent === 'View emojis'
      );
      assert(!!menuItem, 'Holding a body emoji must reach the message menu');
      assert(ancestorTouches.current > 0, 'Body emoji touches must propagate');
      menuItem?.click();
      await delay(600);
      const closers = () => document.querySelectorAll<HTMLElement>('[aria-label="Close emojis"]');
      assert(
        closers().length === 1 && !document.querySelector('[role="dialog"]'),
        'Emoji viewer must replace the menu, in a window of its own'
      );
      const shown = Array.from(document.querySelectorAll('b')).map((name) => name.textContent);
      assert(
        shown.includes('test_emoji') && shown.includes('second'),
        'The emoji viewer must show each shortcode'
      );
      closers()[0].click();
      await delay(400);
      assert(closers().length === 0, 'Emoji viewer must close');
      setResult(
        'PASS: reaction tap, hold, scroll, cancel, mouse recovery, cleanup; body emoji tap/scroll, message long-press menu, View emojis window, shortcode extraction, deduplication and dismissal.'
      );
    } catch (error) {
      setResult(`FAIL: ${String(error)}`);
    }
  };
  return (
    <main style={{ padding: 24 }}>
      <button type="button" onClick={() => setViewer('modal')}>
        Inspect desktop modal
      </button>
      <button type="button" onClick={() => setViewer('drawer')}>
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
              roomId={roomId}
              item={reacted}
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
      <button type="button" onClick={() => setHeights(true)}>
        Inspect a sheet
      </button>
      {heights && (
        <Drawer open requestClose={() => setHeights(false)} scope="heights" label="Heights">
          <div>
            <MenuItem size="300">Row</MenuItem>
            <MenuItem size="300" before={<Icon size="100" src={Icons.Smile} />}>
              Row with an icon
            </MenuItem>
            <Act>Button</Act>
            <Act icon={Icons.Plus}>Button with an icon</Act>
            <Act busy>Busy button</Act>
          </div>
        </Drawer>
      )}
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
          <MessageEmojisItem roomId={roomId} item={message} onClose={() => setMessageMenu(false)} />
        </Drawer>
      )}
      <ScreenSizeProvider value={size}>
        <MessageViewerRenderer />
      </ScreenSizeProvider>
    </main>
  );
}
const container = document.getElementById('root');
if (!container) throw new Error('Missing test root');
createRoot(container).render(
  <Provider store={store}>
    <MockBackendProvider backend={backend} media={fixtureMediaClient(backend.account)}>
      <HiddenMediaProvider value={hidden}>
        <Harness />
      </HiddenMediaProvider>
    </MockBackendProvider>
  </Provider>
);
