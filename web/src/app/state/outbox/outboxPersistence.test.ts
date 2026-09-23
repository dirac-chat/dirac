import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventType, MatrixClient } from 'matrix-js-sdk';
import { resendTextEntry } from './outboxPersistence';
import type { TextOutboxEntry } from './outbox';

const recordingClient = () => {
  const calls: { method: string; args: unknown[] }[] = [];
  const record =
    (method: string) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      return Promise.resolve({ event_id: '$sent' });
    };
  const mx = { sendEvent: record('sendEvent'), sendMessage: record('sendMessage') };
  return { mx: mx as unknown as MatrixClient, calls };
};

const stickerEntry = (threadId?: string) =>
  ({
    kind: 'text',
    txnId: 'txn1',
    roomId: '!room:example.org',
    threadId,
    eventType: EventType.Sticker,
    content: { body: 'wave', url: 'mxc://example.org/wave', info: {} },
  } as unknown as TextOutboxEntry);

test('sticker resend keeps its thread and original txn id', async () => {
  const { mx, calls } = recordingClient();
  const entry = stickerEntry('$root');
  await resendTextEntry(mx, entry);
  assert.deepEqual(calls, [
    {
      method: 'sendEvent',
      args: ['!room:example.org', '$root', EventType.Sticker, entry.content, 'txn1'],
    },
  ]);
});

test('sticker resend without a thread goes to the main timeline', async () => {
  const { mx, calls } = recordingClient();
  const entry = stickerEntry();
  await resendTextEntry(mx, entry);
  assert.deepEqual(calls, [
    {
      method: 'sendEvent',
      args: ['!room:example.org', null, EventType.Sticker, entry.content, 'txn1'],
    },
  ]);
});
