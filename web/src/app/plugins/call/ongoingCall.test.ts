import test from 'node:test';
import assert from 'node:assert/strict';
import { CallNow, changesMicrophone, goesOn, OngoingCall } from './ongoingCall';

const call: CallNow = {
  account: '@ada:example.org',
  roomId: '!hall:example.org',
  name: 'Hall',
  direct: false,
  muted: false,
  camera: false,
  connected: false,
};

const setup = () => {
  const told: string[] = [];
  let ids = 0;
  let time = 100;
  const ongoing = new OngoingCall(
    {
      set: async ({ id, name, muted, since }, answers) =>
        told.push(
          [id, name, muted ? 'muted' : '', since ?? '', answers ?? ''].filter(Boolean).join(' ')
        ),
      end: async (id) => told.push(`end ${id}`),
    },
    () => {
      ids += 1;
      return `call${ids}`;
    },
    () => {
      time += 1;
      return time;
    }
  );
  const said = async () => {
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
    return told.splice(0);
  };
  return { ongoing, said };
};

test('a call keeps its ID and its start through a new frame, and is told once', async () => {
  const { ongoing, said } = setup();
  ongoing.tell(call);
  ongoing.tell({ ...call });
  ongoing.tell({ ...call, connected: true });
  // The frame of a reconnect is not connected yet.
  ongoing.tell({ ...call, connected: false });
  ongoing.tell({ ...call, connected: true, muted: true });
  assert.deepEqual(await said(), ['call1 Hall', 'call1 Hall 101', 'call1 Hall muted 101']);
  ongoing.tell(undefined);
  ongoing.tell(undefined);
  ongoing.tell(call);
  assert.deepEqual(await said(), ['end call1', 'call2 Hall']);
});

test('a call in another room is another one', async () => {
  const { ongoing, said } = setup();
  ongoing.tell({ ...call, connected: true });
  ongoing.tell({ ...call, roomId: '!den:example.org', name: 'Den' });
  assert.deepEqual(await said(), ['call1 Hall 101', 'call2 Den']);
});

test('what the shell asked for is answered also when nothing changed', async () => {
  const { ongoing, said } = setup();
  ongoing.tell(call);
  ongoing.tell(call, 7);
  assert.deepEqual(await said(), ['call1 Hall', 'call1 Hall 7']);
});

test('a shell that fails once hears the next all the same', async () => {
  const heard: string[] = [];
  const { error } = console;
  console.error = () => undefined;
  try {
    const ongoing = new OngoingCall(
      {
        set: async () => {
          throw new Error('not now');
        },
        end: async (id) => heard.push(id),
      },
      () => 'one'
    );
    ongoing.tell(call);
    ongoing.tell(undefined);
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
    assert.deepEqual(heard, ['one']);
  } finally {
    console.error = error;
  }
});

test('a failed call goes on only while it is tried again', () => {
  assert.equal(goesOn(undefined, undefined), true);
  assert.equal(goesOn(undefined, 'connected'), true);
  assert.equal(goesOn('failed', 'connecting'), true);
  assert.equal(goesOn('timeout', 'retrying'), true);
  assert.equal(goesOn('failed', 'failed'), false);
  assert.equal(goesOn('failed', 'connected'), false);
  assert.equal(goesOn('failed', undefined), false);
});

test('muting a muted microphone changes nothing', () => {
  assert.equal(changesMicrophone('mute', true), true);
  assert.equal(changesMicrophone('mute', false), false);
  assert.equal(changesMicrophone('unmute', false), true);
  assert.equal(changesMicrophone('unmute', true), false);
  assert.equal(changesMicrophone('end', true), false);
});
