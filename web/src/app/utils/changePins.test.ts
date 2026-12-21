import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import type { RunCommand } from '../../backend/hooks';
import { BackendError } from '../../backend/client';
import { changePins, pinsShown } from './changePins';

/** A room whose state is written only once `take` lets the write through. */
const roomWith = (pinned: string[]) => {
  const writes: string[][] = [];
  const waiting: (() => void)[] = [];
  let held = pinned;
  // As `useCommand` gives each component one of its own.
  const command = () =>
    (async (method: string, params: { content?: { pinned: string[] } }) => {
      if (method === 'room.getState') return [{ content: { pinned: held } }];
      const next = params.content!.pinned;
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
      writes.push(next);
      held = next;
      return {};
    }) as unknown as RunCommand;
  const take = async () => {
    for (let turns = 0; waiting.length === 0 && turns < 50; turns += 1) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.resolve();
    }
    assert.equal(waiting.length, 1, 'one write is under way');
    waiting.shift()!();
  };
  return { command, take, writes };
};

describe('changePins', () => {
  it('keeps both of two changes made at once from two places', async () => {
    const { command, take, writes } = roomWith(['$old']);
    const pin = changePins(command(), '@me:a.example', '!both:a.example', '$new', true, []);
    const unpin = changePins(command(), '@me:a.example', '!both:a.example', '$old', false, []);
    await take();
    await pin;
    await take();
    await unpin;
    assert.deepEqual(writes, [['$old', '$new'], ['$new']]);
  });

  it('keeps the changes of two accounts apart', async () => {
    const mine = roomWith([]);
    const theirs = roomWith([]);
    const a = changePins(mine.command(), '@a:a.example', '!apart:a.example', '$1', true, []);
    const b = changePins(theirs.command(), '@b:a.example', '!apart:a.example', '$2', true, []);
    await mine.take();
    await theirs.take();
    await Promise.all([a, b]);
    assert.deepEqual([mine.writes, theirs.writes], [[['$1']], [['$2']]]);
  });

  it('goes by what sync brought, not by how long ago a change was made', async () => {
    mock.timers.enable({ apis: ['Date'] });
    try {
      let state = { event_id: '$s1', content: { pinned: ['$1'] } };
      const writes: string[][] = [];
      const command = (async (method: string, params: { content: { pinned: string[] } }) => {
        if (method === 'room.getState') return [state];
        writes.push(params.content.pinned);
        return { eventId: `$w${writes.length}` };
      }) as unknown as RunCommand;
      const change = (id: string, pinned: boolean) =>
        changePins(command, '@me:a.example', '!synced:a.example', id, pinned, []);
      await change('$2', true);
      // Sync stays behind for minutes: the pin is not forgotten.
      mock.timers.tick(300_000);
      await change('$3', true);
      assert.deepEqual(writes[1], ['$1', '$2', '$3']);
      // Sync brought it, and then somebody else took it out again.
      state = { event_id: '$w2', content: { pinned: ['$1', '$2', '$3'] } };
      await change('$4', true);
      state = { event_id: '$w3', content: { pinned: ['$1', '$3', '$4'] } };
      await change('$5', true);
      assert.deepEqual(writes[3], ['$1', '$3', '$4', '$5']);
    } finally {
      mock.timers.reset();
    }
  });

  it('forgets an unpin the list showed: a pin someone adds back stays', async () => {
    let state = { event_id: '$s1', content: { pinned: ['$1', '$2', '$3'] } };
    const writes: string[][] = [];
    const command = (async (method: string, params: { content: { pinned: string[] } }) => {
      if (method === 'room.getState') return [state];
      writes.push(params.content.pinned);
      return { eventId: `$w${writes.length}` };
    }) as unknown as RunCommand;
    const room = '!back:a.example';
    const unpin = (id: string) => changePins(command, '@me:a.example', room, id, false, []);
    // Both go before sync brings the first back.
    await Promise.all([unpin('$3'), unpin('$2')]);
    assert.deepEqual(writes, [['$1', '$2'], ['$1']]);
    pinsShown('@me:a.example', room, ['$1']);
    state = { event_id: '$theirs', content: { pinned: ['$1', '$3'] } };
    pinsShown('@me:a.example', room, ['$1', '$3']);
    await unpin('$1');
    assert.deepEqual(writes[2], ['$3']);
  });

  it('forgets an unpin the list showed before its answer came', async () => {
    let state = { event_id: '$s1', content: { pinned: ['$1', '$2'] } };
    const writes: string[][] = [];
    const room = '!early:a.example';
    const command = (async (method: string, params: { content: { pinned: string[] } }) => {
      if (method === 'room.getState') return [state];
      writes.push(params.content.pinned);
      pinsShown('@me:a.example', room, params.content.pinned);
      return { eventId: `$w${writes.length}` };
    }) as unknown as RunCommand;
    pinsShown('@me:a.example', room, ['$1', '$2']);
    await changePins(command, '@me:a.example', room, '$2', false, []);
    state = { event_id: '$theirs', content: { pinned: ['$1', '$2'] } };
    await changePins(command, '@me:a.example', room, '$1', false, []);
    assert.deepEqual(writes[1], ['$2']);
  });

  it('tells of a refusal, and the next change goes without it', async () => {
    const { command, take, writes } = roomWith([]);
    const refusing = (async (method: string) => {
      if (method === 'room.getState') return [];
      throw new BackendError({
        code: 'matrix',
        message: 'no',
        matrix: { status: 403, errcode: 'M_FORBIDDEN' },
      });
    }) as unknown as RunCommand;
    await assert.rejects(
      changePins(refusing, '@me:a.example', '!refused:a.example', '$1', true, [])
    );
    const next = changePins(command(), '@me:a.example', '!refused:a.example', '$2', true, []);
    await take();
    await next;
    assert.deepEqual(writes, [['$2']]);
  });
});
