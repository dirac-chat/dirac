import test from 'node:test';
import assert from 'node:assert/strict';
import { CallEmbed, relayUnreachable } from './CallEmbed';
import { screenshareAvailable } from './CallControl';
import { FrameJoins, joinMeaning } from './FrameJoins';
import { ElementCallIntent } from './types';

test('calls that start with the camera off use the voice intents', () => {
  const cases: [boolean, boolean, boolean, ElementCallIntent][] = [
    [false, false, true, ElementCallIntent.StartCall],
    [false, false, false, ElementCallIntent.StartCallVoice],
    [false, true, true, ElementCallIntent.JoinExisting],
    [false, true, false, ElementCallIntent.JoinExistingVoice],
    [true, false, true, ElementCallIntent.StartCallDM],
    [true, false, false, ElementCallIntent.StartCallDMVoice],
    [true, true, true, ElementCallIntent.JoinExistingDM],
    [true, true, false, ElementCallIntent.JoinExistingDMVoice],
  ];
  cases.forEach(([dm, ongoing, video, intent]) => {
    assert.equal(CallEmbed.getIntent(dm, ongoing, video), intent, `${dm} ${ongoing} ${video}`);
  });
});

test("the call's frame keeps the color scheme of Element Call's own root, so it paints no canvas", () => {
  const style: Record<string, string> = {};
  const fake = { style } as unknown as HTMLIFrameElement;
  const previous = globalThis.document;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => fake },
  });
  try {
    assert.equal(CallEmbed.getIframe().style.colorScheme, 'normal');
  } finally {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: previous });
  }
});

test("only the call's own frame says that the relay is out of reach", () => {
  const origin = 'https://chat.example.org';
  const frame = {} as Window;
  const data = { type: 'dirac-call-relay-unreachable', port: 34_780 };
  assert.deepEqual(relayUnreachable({ data, source: frame, origin }, frame, origin), {
    port: 34_780,
  });
  // Another frame or window, the page itself, a frame that is gone, another origin.
  assert.equal(relayUnreachable({ data, source: {} as Window, origin }, frame, origin), undefined);
  assert.equal(relayUnreachable({ data, source: null, origin }, null, origin), undefined);
  const elsewhere = { data, source: frame, origin: 'https://example.com' };
  assert.equal(relayUnreachable(elsewhere, frame, origin), undefined);
  // Anything else the frame says, and a port that is none.
  [undefined, null, 'dirac-call-relay-unreachable', { api: 'fromWidget' }].forEach((other) =>
    assert.equal(relayUnreachable({ data: other, source: frame, origin }, frame, origin), undefined)
  );
  ['34780', 0, 70_000, 1.5, undefined].forEach((port) =>
    assert.deepEqual(
      relayUnreachable({ data: { ...data, port }, source: frame, origin }, frame, origin),
      {}
    )
  );
});

test("a join after the frame's first is a Reconnect, and none counts after the user's Hang Up", () => {
  const frame = { hungUp: false, failed: false, joinedBefore: false };
  assert.equal(joinMeaning(frame), 'join');
  // Element Call's Reconnect, pressed before the frame is known to have failed.
  assert.equal(joinMeaning({ ...frame, joinedBefore: true }), 'reconnect');
  assert.equal(joinMeaning({ ...frame, failed: true }), 'reconnect');
  assert.equal(joinMeaning({ ...frame, hungUp: true }), 'ignore');
  assert.equal(joinMeaning({ hungUp: true, failed: true, joinedBefore: true }), 'ignore');
});

test('a join the frame ignored or passed on never counts as joined', () => {
  const joins = new FrameJoins();
  assert.equal(joins.join(), 'join');
  assert.equal(joins.joined, true);
  // Element Call's Reconnect: the new frame joins, not this one.
  joins.left();
  assert.equal(joins.join(), 'reconnect');
  assert.equal(joins.joined, false);

  // A late join after the user's Hang Up, before the widget joined at all.
  const late = new FrameJoins();
  late.hungUp = true;
  assert.equal(late.join(), 'ignore');
  assert.equal(late.joined, false);

  // A join from the error page.
  const failed = new FrameJoins();
  failed.failed = true;
  assert.equal(failed.join(), 'reconnect');
  assert.equal(failed.joined, false);
});

test('Share is shown only while the call offers it, is not leaving, and Element Call has its button', () => {
  assert.equal(screenshareAvailable(true, false, true), true);
  // Not offered (the macOS shell could not keep it to the call, Android, a browser without it).
  assert.equal(screenshareAvailable(false, false, true), false);
  assert.equal(screenshareAvailable(false, false, false), false);
  // End pressed, the call leaving or failed: gone at once.
  assert.equal(screenshareAvailable(true, true, true), false);
  // Element Call's footer not there yet, or gone (the other person left a direct call).
  assert.equal(screenshareAvailable(true, false, false), false);
});
