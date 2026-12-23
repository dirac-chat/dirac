import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { BackendClient, BackendError } from '../../../backend/client';
import type { SendParams } from '../../../backend/protocol.gen';
import { ServerTransport } from '../../../backend/serverTransport';
import { handOver, handOverDelay } from './handOver';

const lost = () =>
  new BackendError({
    code: 'network',
    message: 'The connection to the Dirac server was lost. It may or may not have been done.',
  });
const silent = () => new BackendError({ code: 'timeout', message: 'no answer in time' });

/** A socket to a server, which the test opens, drops and answers on. */
class FakeSocket {
  // eslint-disable-next-line no-use-before-define
  static made: FakeSocket[] = [];

  readyState = 0;

  sent: string[] = [];

  onopen: (() => void) | null = null;

  onmessage: ((event: { data: unknown }) => void) | null = null;

  onclose: (() => void) | null = null;

  constructor() {
    FakeSocket.made.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  drop() {
    this.readyState = 3;
    this.onclose?.();
  }

  /** The messages handed over on it. */
  sends(): { id: number; params: { txnId: string } }[] {
    return this.sent
      .filter((sent) => sent !== 'ping')
      .map((sent) => JSON.parse(sent))
      .filter((up) => up.method === 'timeline.send');
  }
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  assert.ok(done());
};

describe('handOver', () => {
  it('hands a message over again under its ID when the connection dropped on the way', async () => {
    FakeSocket.made = [];
    const transport = new ServerTransport({
      url: 'ws://server.example/_dirac/ws',
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      fetchImpl: (async () => ({ status: 204 })) as unknown as typeof fetch,
    });
    const client = new BackendClient(transport);
    FakeSocket.made[0].open();
    const params: SendParams = {
      roomId: '!room:example.org',
      focus: { t: 'live' },
      showHidden: false,
      content: { msgtype: 'm.text', body: 'on my way' },
      txnId: 'on-my-way',
    };
    const handed = handOver(
      () => client.request('timeline.send', params, '@me:example.org'),
      () => true,
      async () => undefined
    );
    await until(() => FakeSocket.made[0].sends().length === 1);
    FakeSocket.made[0].drop();
    await until(() => FakeSocket.made.length === 2);
    FakeSocket.made[1].open();
    await until(() => FakeSocket.made[1].sends().length === 1);
    const [again] = FakeSocket.made[1].sends();
    assert.equal(again.params.txnId, 'on-my-way');
    FakeSocket.made[1].onmessage?.({
      data: JSON.stringify([
        { t: 'res', id: again.id, ok: true, result: { txnId: 'on-my-way', already: true } },
      ]),
    });
    await handed;
    transport.close();
  });

  it('tells a refusal at once', async () => {
    const refused = new BackendError({ code: 'bad_request', message: 'no' });
    let given = 0;
    const give = async () => {
      given += 1;
      throw refused;
    };
    await assert.rejects(
      handOver(give, () => true),
      refused
    );
    assert.equal(given, 1);
    assert.equal(handOverDelay(new Error('a mistake here'), 0), undefined);
  });

  it('stops once the message is not wanted any more', async () => {
    let wanted = true;
    let given = 0;
    const give = async () => {
      given += 1;
      throw lost();
    };
    await handOver(
      give,
      () => wanted,
      async () => {
        wanted = false;
      }
    );
    assert.equal(given, 1);
  });

  it('goes on while the backend is out of reach, but not for a silent one', () => {
    assert.deepEqual(
      [0, 1, 4, 5, 100].map((retries) => handOverDelay(lost(), retries)),
      [1_000, 2_000, 16_000, 30_000, 30_000]
    );
    assert.equal(handOverDelay(silent(), 2), 4_000);
    assert.equal(handOverDelay(silent(), 3), undefined);
  });
});
