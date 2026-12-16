import test from 'node:test';
import assert from 'node:assert/strict';
import { TauriTransport } from './tauriTransport';
import type { Down, Up } from './protocol.gen';
import { bridgeFault, setBridgeFault } from './bridgeHealth';
import { diagnosticsReport, resetDiagnostics } from '../app/utils/diagnostics';

/**
 * The app as the check meets it: calls answer or not, the channel brings
 * the echo or not, a `send` is answered or never. Each is one way the
 * window's link to the backend fails on a phone.
 */
const app = (how: {
  answers?: boolean;
  channel?: boolean;
  sends?: boolean;
  starting?: boolean;
}) => {
  const { answers = true, channel = true, sends = true, starting = false } = how;
  let deliver: ((batch: Down[]) => void) | undefined;
  const never = new Promise<never>(() => {});
  const invoke = (async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd.endsWith('|connect')) return starting ? never : 1;
    if (cmd.endsWith('|probe') && starting) throw new Error('this window has not connected');
    if (cmd.endsWith('|probe')) {
      if (channel) {
        setTimeout(() =>
          deliver?.([{ t: 'event', kind: 'link.echo', data: args?.number } as Down])
        );
      }
      return answers ? undefined : never;
    }
    if (cmd.endsWith('|send')) return sends ? undefined : never;
    return undefined;
  }) as unknown as NonNullable<ConstructorParameters<typeof TauriTransport>[0]>['invoke'];
  const transport = new TauriTransport({
    invoke,
    channel: () => {
      const made = {
        onmessage: (() => undefined) as (batch: Down[]) => void,
      };
      // What the transport sets is what delivers.
      queueMicrotask(() => {
        deliver = (batch) => made.onmessage(batch);
      });
      return made;
    },
    checkMs: 50,
  });
  return transport;
};

const checked = async (transport: TauriTransport) => {
  transport.check();
  await new Promise((resolve) => {
    setTimeout(resolve, 120);
  });
  const checks = diagnosticsReport().entries.filter((entry) => entry.kind === 'link-check');
  const last = checks[checks.length - 1] as Record<string, unknown> | undefined;
  return { fault: bridgeFault(), note: last };
};

test.beforeEach(() => {
  resetDiagnostics();
  setBridgeFault(undefined);
});

test('answers and channel fine: the backend itself is silent, and no restart is offered', async () => {
  const { fault, note } = await checked(app({}));
  assert.equal(fault, undefined);
  assert.match(JSON.stringify(note), /"verdict":"backend"/);
});

test('the channel dead, answers fine', async () => {
  const { fault, note } = await checked(app({ channel: false }));
  assert.equal(fault, 'channel');
  assert.match(JSON.stringify(note), /"verdict":"channel"/);
});

test('a send unanswered', async () => {
  const transport = app({ sends: false });
  transport.send({ t: 'req', id: 1, method: 'app.state', params: {} } as Up);
  await new Promise((resolve) => {
    setTimeout(resolve, 80);
  });
  const { fault, note } = await checked(transport);
  assert.equal(fault, 'send');
  assert.match(JSON.stringify(note), /"verdict":"send"/);
});

test('nothing answered: a dead pipe', async () => {
  const { fault, note } = await checked(app({ answers: false, channel: false }));
  assert.equal(fault, 'nothing');
  assert.match(JSON.stringify(note), /"verdict":"nothing"/);
  // No IDs and no text: the verdict, and times.
  Object.entries(note ?? {})
    .filter(([key]) => key !== 'kind' && key !== 'verdict')
    .forEach(([, value]) => assert.equal(typeof value === 'number' || value === undefined, true));
});

test('a later check that finds the way fine takes the restart back', async () => {
  const transport = app({});
  setBridgeFault('channel');
  const { fault } = await checked(transport);
  assert.equal(fault, undefined);
});

test('a backend still starting is not taken for a dead way', async () => {
  const { fault, note } = await checked(app({ starting: true }));
  assert.equal(fault, undefined);
  assert.match(JSON.stringify(note), /"verdict":"backend"/);
});
