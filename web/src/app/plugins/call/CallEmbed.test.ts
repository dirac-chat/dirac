import test from 'node:test';
import assert from 'node:assert/strict';
import { CallEmbed, relayUnreachable } from './CallEmbed';

test('what a call is opened for says who it rings, who is there, and whether with a camera', () => {
  const intents = [false, true].flatMap((dm) =>
    [false, true].flatMap((ongoing) =>
      [true, false].map((video) => `${CallEmbed.getIntent(dm, ongoing, video)}`)
    )
  );
  assert.deepEqual(intents, [
    'start_call',
    'start_call_voice',
    'join_existing',
    'join_existing_voice',
    'start_call_dm',
    'start_call_dm_voice',
    'join_existing_dm',
    'join_existing_dm_voice',
  ]);
});

test('the frame of a call may use the devices, and lets what is behind it through', (t) => {
  const page = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (page) Object.defineProperty(globalThis, 'document', page);
    else delete (globalThis as { document?: unknown }).document;
  });
  const createElement = (tag: string) => ({ tag, style: {} });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement } });

  const { style, allow, sandbox } = CallEmbed.getIframe();
  // With another scheme than that of the page in it the frame would be a white or black field.
  assert.equal(style.colorScheme, 'normal');
  ['microphone', 'camera', 'display-capture', 'screen-wake-lock'].forEach((device) =>
    assert.ok(allow.split('; ').includes(device), device)
  );
  assert.ok(!`${sandbox}`.includes('allow-top-navigation'));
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
