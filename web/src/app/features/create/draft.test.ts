import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Draft,
  accessOf,
  addressFits,
  addressOf,
  addressOfName,
  addressText,
  createRequest,
  newDraft,
  offersOf,
} from './draft';

const PARENT = { roomId: '!sky:example.org', via: ['example.org', 'other.example'] };
const draft = (more: Partial<Draft> = {}, inSpace = false): Draft => ({
  ...newDraft('room', inSpace),
  name: 'Winter trip',
  ...more,
});
type State = { type: string; state_key: string; content: Record<string, unknown> };
type Request = Record<string, unknown> & { initial_state: State[] };
const request = (of: Draft, options: Partial<Parameters<typeof createRequest>[1]> = {}): Request =>
  createRequest(of, { version: '12', ...options }) as Request;
const stateOf = (made: Request, type: string) =>
  made.initial_state.find((event) => event.type === type)?.content;
const isEncrypted = (made: Request) => stateOf(made, 'm.room.encryption') !== undefined;

test('a room is private and encrypted from the start, and says nothing not chosen', () => {
  assert.deepEqual(request(draft()), {
    name: 'Winter trip',
    initial_state: [
      {
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      },
      { type: 'm.room.join_rules', state_key: '', content: { join_rule: 'invite' } },
    ],
  });
});

test('encryption: on for invited people and for members of the space, chat and voice alike', () => {
  [false, true].forEach((voice) => {
    assert.ok(isEncrypted(request(draft({ voice }))));
    assert.ok(isEncrypted(request(draft({ voice }, true), { parent: PARENT })));
    assert.ok(isEncrypted(request(draft({ voice, access: 'private' }, true), { parent: PARENT })));
  });
});

test('encryption: off where the user said so, and never where anyone can join', () => {
  assert.ok(!isEncrypted(request(draft({ encrypt: false }))));
  assert.ok(!isEncrypted(request(draft({ access: 'public' }))));
  assert.equal(offersOf(draft({ access: 'public' }), false, '12').encrypt, false);
});

test('encryption: back from "Public" it is what it was before', () => {
  const on = draft({ access: 'public' });
  assert.ok(isEncrypted(request({ ...on, access: 'private' })));
  const off = draft({ access: 'public', encrypt: false });
  assert.ok(!isEncrypted(request({ ...off, access: 'private' })));
});

test('a space is not encrypted, and only those who run it write into it', () => {
  const made = request({ ...newDraft('space', false), name: 'Winter club' });
  assert.ok(!isEncrypted(made));
  assert.deepEqual(made.creation_content, { type: 'm.space' });
  assert.deepEqual(made.power_level_content_override, { events_default: 50 });
});

test('no kind of room is made with a list of levels by event', () => {
  (['room', 'space'] as const).forEach((kind) =>
    (['space', 'private', 'public'] as const).forEach((access) =>
      [false, true].forEach((voice) => {
        const made = request(draft({ kind, access, voice }), { parent: PARENT });
        assert.ok(!JSON.stringify(made).includes('"events"'));
      })
    )
  );
});

test('in a space it names the space and lets its members in', () => {
  const made = request(draft({}, true), { parent: PARENT });
  assert.deepEqual(stateOf(made, 'm.room.join_rules'), {
    join_rule: 'restricted',
    allow: [{ type: 'm.room_membership', room_id: PARENT.roomId }],
  });
  assert.deepEqual(
    made.initial_state.find(({ type }) => type === 'm.space.parent'),
    {
      type: 'm.space.parent',
      state_key: PARENT.roomId,
      content: { canonical: true, via: PARENT.via },
    }
  );
  const knocking = request(draft({ knock: true }, true), { parent: PARENT });
  assert.equal(stateOf(knocking, 'm.room.join_rules')?.join_rule, 'knock_restricted');
});

test('what a version does not know is neither offered nor sent', () => {
  const old = draft({ knock: true, founders: ['@finn:example.org'], version: '6' }, true);
  assert.equal(accessOf(old, true, '6'), 'private');
  assert.deepEqual(offersOf(old, true, '6'), {
    access: ['private', 'public'],
    encrypt: true,
    address: false,
    founders: false,
    knock: false,
  });
  const made = request(old, { version: '6', parent: PARENT });
  assert.deepEqual(stateOf(made, 'm.room.join_rules'), { join_rule: 'invite' });
  assert.equal(made.creation_content, undefined);
  assert.equal(made.room_version, '6');
  // Members of a space come with version 8, and may knock from 10 on.
  assert.deepEqual(offersOf(draft({}, true), true, '8').access, ['space', 'private', 'public']);
  assert.equal(offersOf(draft({}, true), true, '9').knock, false);
  assert.equal(offersOf(draft({}, true), true, '10').knock, true);
  assert.equal(offersOf(draft(), false, '7').knock, true);
  assert.equal(offersOf(draft(), false, '11').founders, false);
});

test('outside a space nobody is offered its members', () => {
  assert.deepEqual(offersOf(draft(), false, '12').access, ['private', 'public']);
});

test('an address and the public list are for public rooms only', () => {
  const open = draft({ access: 'public', listed: true });
  const made = request(open);
  assert.equal(made.room_alias_name, 'winter-trip');
  assert.equal(made.visibility, 'public');
  assert.deepEqual(stateOf(made, 'm.room.join_rules'), { join_rule: 'public' });
  const back = request({ ...open, access: 'private', address: 'trip' });
  assert.equal(back.room_alias_name, undefined);
  assert.equal(back.visibility, undefined);
  assert.equal(request({ ...open, address: '' }).room_alias_name, undefined);
});

test('what is rare: founders, other servers, a voice room, a picture, a topic', () => {
  const made = request(
    draft({ founders: ['@finn:example.org'], federate: false, voice: true, topic: ' Snow ' }),
    { picture: 'mxc://example.org/one' }
  );
  assert.deepEqual(made.creation_content, {
    type: 'org.matrix.msc3417.call',
    'm.federate': false,
    additional_creators: ['@finn:example.org'],
  });
  assert.deepEqual(stateOf(made, 'org.matrix.msc3401.call'), {});
  assert.deepEqual(stateOf(made, 'm.room.avatar'), { url: 'mxc://example.org/one' });
  assert.equal(made.topic, 'Snow');
});

test('an address follows the name until it is changed', () => {
  assert.equal(addressOfName('  Café & Bar, 2nd floor! '), 'cafe-bar-2nd-floor');
  assert.equal(addressOfName('天文'), '');
  assert.equal(addressOf(draft()), 'winter-trip');
  assert.equal(addressOf(draft({ address: 'snow' })), 'snow');
  assert.equal(addressOf(draft({ address: '' })), '');
  assert.equal(addressText('My Room_1=x.y#:é'), 'my-room_1=x.ye');
  assert.ok(addressFits('a'.repeat(242), 'example.org'));
  assert.ok(!addressFits('a'.repeat(243), 'example.org'));
});
