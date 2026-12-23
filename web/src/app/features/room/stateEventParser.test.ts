import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseMembership, parseProfileChange } from './memberEventParser';
import { makeStateEventParser } from './stateEventParser';

const NAMES: Record<number, string> = { 100: 'Admin', 50: 'Moderator', 0: 'Member' };
const parse = makeStateEventParser({
  memberName: (userId) => userId.slice(1, userId.indexOf(':')),
  roomName: () => undefined,
  powerName: (power) => NAMES[power] ?? `${power}`,
});

/** What the line about changed power levels says; `hidden` when there is none. */
const line = (prevContent: Record<string, unknown>, content: Record<string, unknown>) => {
  const parsed = parse({
    type: 'm.room.power_levels',
    stateKey: '',
    sender: '@ada:example.org',
    content,
    prevContent,
  });
  assert.ok(parsed);
  if (parsed.hide) return 'hidden';
  const said = renderToStaticMarkup(parsed.body).replace(/<[^>]+>/g, '');
  return parsed.details ? `${said}: ${parsed.details}` : said;
};

const users = { '@ada:example.org': 100 };
/** The defaults of the Matrix specification, all written down. */
const DEFAULTS = {
  users_default: 0,
  events_default: 0,
  state_default: 50,
  invite: 0,
  redact: 50,
  kick: 50,
  ban: 50,
  notifications: { room: 50 },
};

test('defaults written down for the first time, or removed, change nothing', () => {
  const written = { users, ...DEFAULTS, events: { 'm.room.name': 50, 'm.room.message': 0 } };
  assert.equal(line({ users }, written), 'hidden');
  assert.equal(line(written, { users }), 'hidden');
  Object.entries(DEFAULTS).forEach(([key, value]) => {
    assert.equal(line({ users }, { users, [key]: value }), 'hidden', key);
    assert.equal(line({ users, [key]: value }, { users }), 'hidden', key);
  });
});

test('beside them, only what really changed is said', () => {
  assert.equal(
    line({ users }, { users, ...DEFAULTS, kick: 100 }),
    'ada updated room permissions: Remove members: Moderator → Admin'
  );
  assert.equal(
    line({ users }, { users: { ...users, '@bram:example.org': 50 }, ...DEFAULTS }),
    'ada promoted bram to Moderator: Member → Moderator'
  );
});

test('a level that is removed goes back to its default', () => {
  const others = [
    ['ban', 'Ban members', 'Moderator'],
    ['kick', 'Remove members', 'Moderator'],
    ['redact', 'Delete messages', 'Moderator'],
    ['state_default', 'Change room settings', 'Moderator'],
    ['invite', 'Invite members', 'Member'],
    ['events_default', 'Send messages', 'Member'],
    ['users_default', 'Default member role', 'Member'],
  ];
  others.forEach(([key, label, usual]) =>
    assert.equal(
      line({ users, [key]: 100 }, { users }),
      `ada updated room permissions: ${label}: Admin → ${usual}`
    )
  );
  assert.equal(
    line({ users, notifications: { room: 100 } }, { users }),
    'ada updated room permissions: Ping @room: Admin → Moderator'
  );
});

test('a type without a level of its own takes the one for messages or for state', () => {
  assert.equal(
    line({ users }, { users, events: { 'm.room.topic': 0 } }),
    'ada updated room permissions: Change room topic: Moderator → Member'
  );
  assert.equal(
    line({ users }, { users, events: { 'm.reaction': 50 } }),
    'ada updated room permissions: Send reactions: Member → Moderator'
  );
  const raised = { users, state_default: 100 };
  assert.equal(line(raised, { ...raised, events: { 'm.room.topic': 100 } }), 'hidden');
});

test('a change the app has no words for is still said to be one', () => {
  assert.equal(line({ users }, { users, 'org.example.more': 1 }), 'ada updated room permissions');
});

test('long lists are compared in little time', () => {
  const many = (from: number) => Array.from({ length: 20_000 }, (_, at) => `$event-${from + at}`);
  const change = (type: string, prevContent: object, content: object) =>
    parse({
      type,
      stateKey: '',
      sender: '@ada:example.org',
      content: { ...content },
      prevContent: { ...prevContent },
    });
  const from = performance.now();
  const parsed = change('m.room.pinned_events', { pinned: many(0) }, { pinned: many(20_000) });
  assert.ok(performance.now() - from < 500, `${performance.now() - from} ms`);
  assert.match(renderToStaticMarkup(parsed?.body), /changed the pinned messages/);
});

test('the words after a name run as they do, whatever is in the name', () => {
  const name = 'Ada\u202e';
  const apart = `<b><bdi>${name}</bdi></b>`;
  const member = { t: 'membership', userId: '@ada:example.org' } as const;
  const joined = parseMembership(
    { ...member, change: 'joined', content: { displayname: name }, prevContent: {} },
    name
  );
  assert.equal(renderToStaticMarkup(joined.body), `${apart} joined the room`);
  const kicked = parseMembership(
    { ...member, change: 'kicked', content: {}, prevContent: { displayname: 'Bo' } },
    name
  );
  assert.equal(renderToStaticMarkup(kicked.body), `${apart} kicked <b>Bo</b> `);
  const renamed = parseProfileChange(
    { t: 'profile', userId: '@ada:example.org', displayName: { old: name, new: 'Ada' } },
    'Ada'
  );
  assert.equal(renderToStaticMarkup(renamed.body), `${apart} changed display name to <b>Ada</b>`);
  const topic = makeStateEventParser({
    memberName: () => name,
    roomName: () => undefined,
    powerName: (power) => `${power}`,
  })({
    type: 'm.room.topic',
    stateKey: '',
    sender: '@ada:example.org',
    content: { topic: 'Tides' },
    prevContent: {},
  });
  assert.ok(renderToStaticMarkup(topic?.body).startsWith(apart));
});

test('without power levels before, the room was set up', () => {
  assert.equal(line({}, { users }), 'ada set up the room permissions: Everyone joins as Member');
});
