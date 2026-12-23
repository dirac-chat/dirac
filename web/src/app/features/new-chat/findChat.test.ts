import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatSources, directRooms, findChat } from './findChat';

const ADA = '@ada:harbor.example';

/** What the app and the homeserver know, and what was asked. */
const world = (fields: Partial<ChatSources> = {}) => {
  const asked: string[] = [];
  const { direct = async () => null, joined = async () => [], ...rest } = fields;
  return {
    asked,
    sources: {
      chat: () => undefined,
      open: () => undefined,
      ...rest,
      direct: () => {
        asked.push('direct');
        return direct();
      },
      joined: () => {
        asked.push('joined');
        return joined();
      },
    },
  };
};

test('a chat among the rooms is there without asking anything', async () => {
  const { asked, sources } = world({ chat: () => '!a' });
  assert.equal(await findChat(ADA, sources), '!a');
  assert.deepEqual(asked, []);
});

test('the list is waited for, and only a room missing here is asked about', async () => {
  const nobody = world({ direct: async () => ({ '@finn:harbor.example': ['!f'] }) });
  assert.equal(await findChat(ADA, nobody.sources), undefined);
  assert.deepEqual(nobody.asked, ['direct']);

  const left = world({ direct: async () => ({ [ADA]: ['!left'] }), open: () => false });
  assert.equal(await findChat(ADA, left.sources), undefined);
  assert.deepEqual(left.asked, ['direct']);

  const missing = world({
    direct: async () => ({ [ADA]: ['!gone', '!there'] }),
    joined: async () => ['!other', '!there'],
  });
  assert.equal(await findChat(ADA, missing.sources), '!there');
  assert.deepEqual(missing.asked, ['direct', 'joined']);

  const gone = world({ direct: async () => ({ [ADA]: ['!gone'] }), joined: async () => ['!x'] });
  assert.equal(await findChat(ADA, gone.sources), undefined);
});

test('a room that comes in meanwhile is the chat', async () => {
  let here = false;
  const { sources } = world({
    direct: async () => ({ [ADA]: ['!late'] }),
    open: () => here || undefined,
    joined: async () => {
      here = true;
      return [];
    },
  });
  assert.equal(await findChat(ADA, sources), '!late');
});

test('without an answer it fails: nobody may take that for "no chat"', async () => {
  const fails = async () => {
    throw new Error('Not now');
  };
  await assert.rejects(findChat(ADA, world({ direct: fails }).sources), /Not now/);
  const direct = async () => ({ [ADA]: ['!a'] });
  await assert.rejects(findChat(ADA, world({ direct, joined: fails }).sources), /Not now/);
});

test('a list that is none names nobody', () => {
  assert.deepEqual(directRooms({ [ADA]: ['!old', 7, '!new'] }, ADA), ['!new', '!old']);
  [null, undefined, {}, { [ADA]: '!a' }, 'x'].forEach((list) =>
    assert.deepEqual(directRooms(list, ADA), [])
  );
});
