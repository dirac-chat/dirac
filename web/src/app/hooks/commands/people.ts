import { directChatIo, convertToDirectChat, convertToRoom } from '../../utils/directChat';
import { readFlags } from '../../utils/commandFlags';
import { forWords } from '../../utils/commandWords';
import { homeserverStateReader } from '../../utils/homeserverState';
import { isServerName, isUserId } from '../../utils/matrix';
import { isOnServer } from '../../utils/isOnServer';
import { rateLimited } from '../../utils/rateLimited';
import type { JsonValue } from '../../../backend/protocol.gen';
import { StateEvent } from '../../../types/matrix/room';
import { encryptionState } from '../../features/create/draft';
import { historyShareDone, historyShareText, sendInvite } from '../../state/historyShare';
import { cancelInvitations } from '../cancelInvitations';
import { eachWord, throwFailures } from './eachWord';
import { Run, Tools } from './tools';

export const USER = 'a user ID';
export const USER_OR_SERVER = 'a user ID or a server name';

/** Whether a word can be meant as a server: a single word is none. */
const isServer = (word: string): boolean =>
  isServerName(word) && (/[.:]/.test(word) || word.toLowerCase() === 'localhost');

export const isUserOrServer = (word: string): boolean => isUserId(word) || isServer(word);

type MemberEvent = { state_key?: string; content?: { membership?: string } } | null;

/**
 * The people that user IDs and servers name, each once, and the servers that
 * nobody is from. `counts` says which of a server's people are meant.
 */
export const peopleOf = async (
  { command, roomId }: Tools,
  words: string[],
  counts: (membership: string | undefined, userId: string) => boolean
): Promise<{ people: string[]; empty: string[] }> => {
  if (words.every(isUserId)) return { people: [...new Set(words)], empty: [] };
  const members = (await command('room.getState', {
    roomId,
    type: StateEvent.RoomMember,
  })) as MemberEvent[];
  const counted = members.flatMap((event) => {
    const userId = event?.state_key;
    return userId && counts(event?.content?.membership, userId) ? [userId] : [];
  });
  const empty: string[] = [];
  const people = words.flatMap((word) => {
    if (isUserId(word)) return [word];
    const theirs = counted.filter((userId) => isOnServer(userId, word));
    if (theirs.length === 0) empty.push(word);
    return theirs;
  });
  return { people: [...new Set(people)], empty };
};

export const throwEmpty = (empty: string[]) => {
  if (empty.length > 0) throw new Error(`nobody else here is from ${empty.join(', ')}`);
};

const removal =
  (method: 'room.kick' | 'room.ban', counts: (membership: string | undefined) => boolean): Run =>
  (tools, payload) => {
    const { account, command, roomId } = tools;
    const { content, flags } = readFlags(payload, ['r']);
    return forWords(content, USER_OR_SERVER, isUserOrServer, async (words) => {
      const { people, empty } = await peopleOf(
        tools,
        words,
        (membership, userId) => userId !== account && counts(membership)
      );
      const failures = await rateLimited(people, (userId) =>
        command(method, { roomId, userId, reason: flags.r })
      );
      throwFailures(failures, people.length);
      throwEmpty(empty);
    });
  };

export const kick = removal('room.kick', (membership) =>
  ['join', 'invite', 'knock'].includes(membership ?? 'leave')
);
/** Also who left, so that they cannot come back. */
export const ban = removal('room.ban', () => true);

export const unban: Run = ({ command, roomId }, payload) =>
  eachWord(payload, USER, isUserId, (userId) => command('room.unban', { roomId, userId }));

export const invite: Run = ({ account, command, roomId, notify }, payload) => {
  const { content, flags } = readFlags(payload, ['r']);
  const reason = flags.r;
  const inviteOne = async (userId: string) => {
    const share = await sendInvite(account, roomId, userId, async () => {
      const { history } = await command('room.invite', { roomId, userId, reason });
      return history;
    });
    if (share && !historyShareDone(share)) {
      notify(`${userId} is invited. ${historyShareText(share, userId)}`, 'error');
    }
  };
  return eachWord(content, USER, isUserId, inviteOne, reason === undefined ? '' : `-r ${reason}`);
};

export const disinvite: Run = ({ command, roomId, notify }, payload) => {
  const { content, flags } = readFlags(payload, ['r']);
  const readState = homeserverStateReader(command);
  return forWords(content, USER, isUserId, async (users) => {
    const { leftAlone, failures } = await cancelInvitations(
      users,
      (userId) => readState(roomId, StateEvent.RoomMember, userId),
      (userId) => command('room.kick', { roomId, userId, reason: flags.r })
    );
    if (leftAlone.length > 0) notify(leftAlone.join(' '), 'error');
    throwFailures(failures, new Set(users).size);
  });
};

export const ignore: Run = ({ command }, payload) =>
  forWords(payload, USER, isUserId, (userIds) => command('user.ignore', { userIds }));

export const unignore: Run = ({ command }, payload) =>
  forWords(payload, USER, isUserId, (userIds) => command('user.unignore', { userIds }));

export const startDm: Run = ({ account, command, rooms, readDirects, openRoom }, payload) =>
  forWords(
    payload,
    "another user's ID",
    (word) => isUserId(word) && word !== account,
    async (words) => {
      const users = [...new Set(words)];
      const theirs = users.length === 1 ? readDirects()?.[users[0]] : undefined;
      const chat = (Array.isArray(theirs) ? theirs : []).find(
        (roomId): roomId is string =>
          typeof roomId === 'string' && rooms.get(roomId)?.membership === 'joined'
      );
      if (chat) {
        openRoom(chat);
        return;
      }
      const { roomId } = await command('room.create', {
        request: {
          is_direct: true,
          invite: users,
          visibility: 'private',
          preset: 'trusted_private_chat',
          initial_state: [encryptionState()],
        },
      });
      openRoom(roomId);
    }
  );

const directChats = ({ account, command, roomId }: Tools) =>
  directChatIo(
    {
      raw: (method, path) => command('raw.request', { method, path }),
      setAccountData: (type, content) =>
        command('account.setData', { type, content: content as JsonValue }),
    },
    roomId,
    account
  );

export const convertToDm: Run = (tools) =>
  convertToDirectChat(directChats(tools), tools.roomId, tools.account);

export const convertFromDm: Run = (tools) => convertToRoom(directChats(tools), tools.roomId);
