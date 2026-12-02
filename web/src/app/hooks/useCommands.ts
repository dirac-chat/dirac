import { useMemo, useRef } from 'react';
import { isRoomAlias, isRoomId, isServerName, isUserId } from '../utils/matrix';
import { useRoomNavigate } from './useRoomNavigate';
import { usePushNotice } from './useNotice';
import { StateEvent } from '../../types/matrix/room';
import { splitWithSpace } from '../utils/common';
import { createRoomEncryptionState } from '../components/create-room';
import { rateLimited } from '../utils/rateLimited';
import { useAccount, useCommand } from '../../backend/hooks';
import { JsonValue } from '../../backend/protocol.gen';
import { useAccountDataContent, useRooms } from './useRooms';
import {
  MemberStateEvent,
  DirectChatIo,
  convertToDirectChat,
  convertToRoom,
} from '../utils/directChat';
import { BackendError } from '../../backend/client';

export const SHRUG = '¯\\_(ツ)_/¯';
export const TABLEFLIP = '(╯°□°)╯︵ ┻━┻';
export const UNFLIP = '┬─┬ノ( º_ºノ)';

const FLAG_PAT = '(?:^|\\s)-(\\w+)\\b';
const FLAG_REG = new RegExp(FLAG_PAT);
const FLAG_REG_G = new RegExp(FLAG_PAT, 'g');

export const splitPayloadContentAndFlags = (payload: string): [string, string | undefined] => {
  const flagMatch = payload.match(FLAG_REG);

  if (!flagMatch) {
    return [payload, undefined];
  }
  const content = payload.slice(0, flagMatch.index);
  const flags = payload.slice(flagMatch.index);

  return [content, flags];
};

export const parseFlags = (flags: string | undefined): Record<string, string | undefined> => {
  const result: Record<string, string> = {};
  if (!flags) return result;

  const matches: { key: string; index: number; match: string }[] = [];

  for (let match = FLAG_REG_G.exec(flags); match !== null; match = FLAG_REG_G.exec(flags)) {
    matches.push({ key: match[1], index: match.index, match: match[0] });
  }

  for (let i = 0; i < matches.length; i += 1) {
    const { key, match } = matches[i];
    const start = matches[i].index + match.length;
    const end = i + 1 < matches.length ? matches[i + 1].index : flags.length;
    const value = flags.slice(start, end).trim();
    result[key] = value;
  }

  return result;
};

export const parseUsers = (payload: string): string[] => {
  const users: string[] = [];

  splitWithSpace(payload).forEach((item) => {
    if (isUserId(item)) {
      users.push(item);
    }
  });

  return users;
};

export const parseServers = (payload: string): string[] => {
  const servers: string[] = [];

  splitWithSpace(payload).forEach((item) => {
    if (isServerName(item)) {
      servers.push(item);
    }
  });

  return servers;
};

export const parseTimestampFlag = (input: string): number | undefined => {
  const match = input.match(/^(\d+(?:\.\d+)?)([dhms])$/); // supports floats like 1.5d

  if (!match) {
    return undefined;
  }

  const value = parseFloat(match[1]); // supports decimal values
  const unit = match[2];

  const now = Date.now(); // in milliseconds
  let delta = 0;

  switch (unit) {
    case 'd':
      delta = value * 24 * 60 * 60 * 1000;
      break;
    case 'h':
      delta = value * 60 * 60 * 1000;
      break;
    case 'm':
      delta = value * 60 * 1000;
      break;
    case 's':
      delta = value * 1000;
      break;
    default:
      return undefined;
  }

  const timestamp = now - delta;
  return timestamp;
};

export type CommandExe = (payload: string) => Promise<void>;

export enum Command {
  Me = 'me',
  Notice = 'notice',
  Shrug = 'shrug',
  StartDm = 'startdm',
  Join = 'join',
  Leave = 'leave',
  Invite = 'invite',
  DisInvite = 'disinvite',
  Kick = 'kick',
  Ban = 'ban',
  UnBan = 'unban',
  Ignore = 'ignore',
  UnIgnore = 'unignore',
  MyRoomNick = 'myroomnick',
  MyRoomAvatar = 'myroomavatar',
  ConvertToDm = 'converttodm',
  ConvertToRoom = 'converttoroom',
  TableFlip = 'tableflip',
  UnFlip = 'unflip',
  Delete = 'delete',
  Acl = 'acl',
  Poll = 'poll',
}

export type CommandContent = {
  name: string;
  description: string;
  exe: CommandExe;
};

export type CommandRecord = Record<Command, CommandContent>;

type MemberEvent = MemberStateEvent;

type DirectContent = Record<string, string[]>;

type MessagesPage = {
  end?: string;
  chunk?: {
    event_id: string;
    type: string;
    sender: string;
    unsigned?: { redacted_because?: unknown };
  }[];
};

type ServerAclContent = {
  allow?: string[];
  allow_ip_literals?: boolean;
  deny?: string[];
};

const DIRECT = 'm.direct';

/**
 * What the composer's slash commands do in a room. The commands that only
 * change how the text is sent do nothing here: the composer handles them.
 */
export const useCommands = (roomId: string): CommandRecord => {
  const { navigateRoom } = useRoomNavigate();
  const pushNotice = usePushNotice();
  const command = useCommand();
  const account = useAccount();
  const rooms = useRooms();
  // Read when a command runs, not when the commands are made.
  const direct = useAccountDataContent<DirectContent>(DIRECT);
  const directRef = useRef(direct);
  directRef.current = direct;

  const commands: CommandRecord = useMemo(() => {
    const raw = (method: string, path: string, query?: [string, string][], body?: JsonValue) =>
      command('raw.request', { method, path, query, body });
    const roomPath = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}`;

    const getState = async <T>(type: string, stateKey = ''): Promise<T | undefined> => {
      const [event] = await command('room.getState', { roomId, type, stateKey });
      return (event as { content?: T } | undefined)?.content;
    };
    const setState = (type: string, content: unknown, stateKey = '') =>
      command('room.setState', { roomId, type, stateKey, content: content as JsonValue });

    /** The members of the room whose user IDs are on one of the servers. */
    const serverMembers = async (servers: string[], withBanned: boolean): Promise<string[]> => {
      if (servers.length === 0) return [];
      const events = (await command('room.getState', {
        roomId,
        type: StateEvent.RoomMember,
      })) as MemberEvent[];
      return events
        .filter((event) => withBanned || event.content?.membership !== 'ban')
        .map((event) => event.state_key)
        .filter(
          (userId): userId is string =>
            typeof userId === 'string' && servers.some((server) => userId.endsWith(`:${server}`))
        );
    };

    /** The account's record of its direct chats, as it stands. */
    const directContent = (): DirectContent => {
      const content = directRef.current;
      return content && typeof content === 'object' ? { ...content } : {};
    };

    /**
     * What turning a room into a direct chat and back reads and writes: the
     * room's complete member list and the account's list of direct chats,
     * both as the homeserver has them at that moment.
     */
    const directIo = (): DirectChatIo => ({
      members: async () => {
        const response = (await raw('GET', `${roomPath}/members`).catch(() => null)) as {
          chunk?: MemberStateEvent[];
        } | null;
        if (!Array.isArray(response?.chunk)) {
          throw new Error("the room's members could not be read, so nothing was changed");
        }
        return response.chunk;
      },
      readDirect: async () => {
        try {
          const content = await raw(
            'GET',
            `/_matrix/client/v3/user/${encodeURIComponent(account)}/account_data/${DIRECT}`
          );
          return content && typeof content === 'object' && !Array.isArray(content)
            ? (content as Record<string, unknown>)
            : {};
        } catch (error) {
          // An account that never had direct chats has no such data.
          if (error instanceof BackendError && error.matrix?.status === 404) return {};
          throw error;
        }
      },
      writeDirect: (content) =>
        command('account.setData', { type: DIRECT, content: content as JsonValue }),
    });

    const fail = (what: string, error: unknown) =>
      pushNotice(`${what}: ${error instanceof Error ? error.message : 'unknown error'}`, 'error');

    const record: CommandRecord = {
      [Command.Me]: {
        name: Command.Me,
        description: 'Send action message',
        exe: async () => undefined,
      },
      [Command.Notice]: {
        name: Command.Notice,
        description: 'Send notice message',
        exe: async () => undefined,
      },
      [Command.Shrug]: {
        name: Command.Shrug,
        description: 'Send ¯\\_(ツ)_/¯ as message',
        exe: async () => undefined,
      },
      [Command.TableFlip]: {
        name: Command.TableFlip,
        description: `Send ${TABLEFLIP} as message`,
        exe: async () => undefined,
      },
      [Command.UnFlip]: {
        name: Command.UnFlip,
        description: `Send ${UNFLIP} as message`,
        exe: async () => undefined,
      },
      [Command.StartDm]: {
        name: Command.StartDm,
        description: 'Start direct message with user. Example: /startdm userId1',
        exe: async (payload) => {
          const rawIds = splitWithSpace(payload);
          const userIds = rawIds.filter((id) => isUserId(id) && id !== account);
          if (userIds.length === 0) return;
          if (userIds.length === 1) {
            const existing = directContent()[userIds[0]];
            const dmRoomId = Array.isArray(existing)
              ? existing.find((id) => rooms.get(id)?.membership === 'joined')
              : undefined;
            if (dmRoomId) {
              navigateRoom(dmRoomId);
              return;
            }
          }
          // The backend records a room created as direct in the account's
          // list of direct chats.
          const result = await command('room.create', {
            request: {
              is_direct: true,
              invite: userIds,
              visibility: 'private',
              preset: 'trusted_private_chat',
              initial_state: [createRoomEncryptionState()],
            },
          });
          navigateRoom(result.roomId);
        },
      },
      [Command.Join]: {
        name: Command.Join,
        description: 'Join room with address. Example: /join address1 address2',
        exe: async (payload) => {
          const rawIds = splitWithSpace(payload);
          const roomIdOrAliases = rawIds.filter(
            (idOrAlias) => isRoomId(idOrAlias) || isRoomAlias(idOrAlias)
          );
          await Promise.all(
            roomIdOrAliases.map((idOrAlias) => command('room.join', { idOrAlias, via: [] }))
          );
        },
      },
      [Command.Leave]: {
        name: Command.Leave,
        description: 'Leave current room.',
        exe: async (payload) => {
          if (payload.trim() === '') {
            await command('room.leave', { roomId });
            return;
          }
          const rawIds = splitWithSpace(payload);
          const roomIds = rawIds.filter((id) => isRoomId(id));
          await Promise.all(roomIds.map((id) => command('room.leave', { roomId: id })));
        },
      },
      [Command.Invite]: {
        name: Command.Invite,
        description: 'Invite user to room. Example: /invite userId1 userId2 [-r reason]',
        exe: async (payload) => {
          const [content, flags] = splitPayloadContentAndFlags(payload);
          const users = parseUsers(content);
          const reason = parseFlags(flags).r;
          await Promise.all(
            users.map((userId) => command('room.invite', { roomId, userId, reason }))
          );
        },
      },
      [Command.DisInvite]: {
        name: Command.DisInvite,
        description: 'Disinvite user to room. Example: /disinvite userId1 userId2 [-r reason]',
        exe: async (payload) => {
          const [content, flags] = splitPayloadContentAndFlags(payload);
          const users = parseUsers(content);
          const reason = parseFlags(flags).r;
          await Promise.all(
            users.map((userId) => command('room.kick', { roomId, userId, reason }))
          );
        },
      },
      [Command.Kick]: {
        name: Command.Kick,
        description: 'Kick user from room. Example: /kick userId1 userId2 servername [-r reason]',
        exe: async (payload) => {
          const [content, flags] = splitPayloadContentAndFlags(payload);
          const users = parseUsers(content);
          const reason = parseFlags(flags).r;
          (await serverMembers(parseServers(content), false)).forEach((user) => {
            if (!users.includes(user)) users.push(user);
          });
          await rateLimited(users, (userId) => command('room.kick', { roomId, userId, reason }));
        },
      },
      [Command.Ban]: {
        name: Command.Ban,
        description: 'Ban user from room. Example: /ban userId1 userId2 servername [-r reason]',
        exe: async (payload) => {
          const [content, flags] = splitPayloadContentAndFlags(payload);
          const users = parseUsers(content);
          const reason = parseFlags(flags).r;
          (await serverMembers(parseServers(content), true)).forEach((user) => {
            if (!users.includes(user)) users.push(user);
          });
          await rateLimited(users, (userId) => command('room.ban', { roomId, userId, reason }));
        },
      },
      [Command.UnBan]: {
        name: Command.UnBan,
        description: 'Unban user from room. Example: /unban userId1 userId2',
        exe: async (payload) => {
          const users = splitWithSpace(payload).filter((id) => isUserId(id));
          await Promise.all(users.map((userId) => command('room.unban', { roomId, userId })));
        },
      },
      [Command.Ignore]: {
        name: Command.Ignore,
        description: 'Ignore user. Example: /ignore userId1 userId2',
        exe: async (payload) => {
          const userIds = splitWithSpace(payload).filter((id) => isUserId(id));
          if (userIds.length > 0) await command('user.ignore', { userIds });
        },
      },
      [Command.UnIgnore]: {
        name: Command.UnIgnore,
        description: 'Unignore user. Example: /unignore userId1 userId2',
        exe: async (payload) => {
          const userIds = splitWithSpace(payload).filter((id) => isUserId(id));
          if (userIds.length > 0) await command('user.unignore', { userIds });
        },
      },
      [Command.MyRoomNick]: {
        name: Command.MyRoomNick,
        description: 'Change nick in current room.',
        exe: async (payload) => {
          const nick = payload.trim();
          if (nick === '') return;
          const content = await getState<Record<string, unknown>>(StateEvent.RoomMember, account);
          if (!content) return;
          await setState(StateEvent.RoomMember, { ...content, displayname: nick }, account);
        },
      },
      [Command.MyRoomAvatar]: {
        name: Command.MyRoomAvatar,
        description:
          'Change your avatar in this room. /myroomavatar mxc://xyzabc to set, /myroomavatar (or reset) to revert to your account avatar.',
        exe: async (payload) => {
          const arg = payload.trim();
          const isReset = arg === '' || arg === 'reset' || arg === 'remove';
          if (!isReset && !arg.match(/^mxc:\/\/\S+$/)) {
            pushNotice(
              'Usage: /myroomavatar mxc://… to set, or /myroomavatar to revert to your account avatar.',
              'error'
            );
            return;
          }

          const content = await getState<Record<string, unknown>>(StateEvent.RoomMember, account);
          if (!content) {
            pushNotice('Could not read your membership in this room.', 'error');
            return;
          }

          try {
            let avatarUrl = arg;
            if (isReset) {
              const profile = (await raw(
                'GET',
                `/_matrix/client/v3/profile/${encodeURIComponent(account)}`
              ).catch(() => undefined)) as { avatar_url?: string } | null | undefined;
              avatarUrl = profile?.avatar_url ?? '';
            }

            await setState(StateEvent.RoomMember, { ...content, avatar_url: avatarUrl }, account);

            pushNotice(
              isReset
                ? 'Reverted your avatar in this room to your account avatar.'
                : 'Updated your avatar in this room.',
              'success'
            );
          } catch (err) {
            fail("Couldn't update your room avatar", err);
          }
        },
      },
      [Command.ConvertToDm]: {
        name: Command.ConvertToDm,
        description: 'Convert room to direct message',
        exe: async () => {
          await convertToDirectChat(directIo(), roomId, account);
        },
      },
      [Command.ConvertToRoom]: {
        name: Command.ConvertToRoom,
        description: 'Convert direct message to room',
        exe: async () => {
          await convertToRoom(directIo(), roomId);
        },
      },
      [Command.Delete]: {
        name: Command.Delete,
        description:
          'Delete messages from users. Example: /delete userId1 servername -past 1d|2h|5m|30s [-t m.room.message] [-r spam]',
        exe: async (payload) => {
          const [content, flags] = splitPayloadContentAndFlags(payload);
          const users = parseUsers(content);

          const flagToContent = parseFlags(flags);
          const reason = flagToContent.r;
          const pastContent = flagToContent.past ?? '';
          const msgTypeContent = flagToContent.t;
          const messageTypes: string[] = msgTypeContent ? splitWithSpace(msgTypeContent) : [];

          const ts = parseTimestampFlag(pastContent);
          if (!ts) return;

          (await serverMembers(parseServers(content), true)).forEach((user) => {
            if (!users.includes(user)) users.push(user);
          });

          // The first event after the given time, and from there every page
          // of the room up to now.
          const start = (await raw(
            'GET',
            `/_matrix/client/v1/rooms/${encodeURIComponent(roomId)}/timestamp_to_event`,
            [
              ['ts', String(Math.floor(ts))],
              ['dir', 'f'],
            ]
          )) as { event_id: string };
          const context = (await raw(
            'GET',
            `${roomPath}/context/${encodeURIComponent(start.event_id)}`,
            [['limit', '0']]
          )) as { start?: string };

          let txn = 0;
          const redact = (eventId: string) => {
            txn += 1;
            return raw(
              'PUT',
              `${roomPath}/redact/${encodeURIComponent(eventId)}/delete-${Date.now()}-${txn}`,
              undefined,
              reason ? { reason } : {}
            );
          };

          let token = context.start;
          while (token) {
            // eslint-disable-next-line no-await-in-loop
            const page = (await raw('GET', `${roomPath}/messages`, [
              ['from', token],
              ['dir', 'f'],
              ['limit', '20'],
            ])) as MessagesPage;
            // Nothing more to read once a page comes back empty.
            token = page.chunk && page.chunk.length > 0 ? page.end : undefined;

            const eventIds = (page.chunk ?? [])
              .filter(
                (roomEvent) =>
                  (messageTypes.length > 0 ? messageTypes.includes(roomEvent.type) : true) &&
                  users.includes(roomEvent.sender) &&
                  roomEvent.unsigned?.redacted_because === undefined
              )
              .map((roomEvent) => roomEvent.event_id);

            // eslint-disable-next-line no-await-in-loop
            await rateLimited(eventIds, redact);
          }
        },
      },
      [Command.Acl]: {
        name: Command.Acl,
        description:
          'Manage server access control list. Example /acl [-a servername1] [-d servername2] [-ra servername1] [-rd servername2]',
        exe: async (payload) => {
          const [, flags] = splitPayloadContentAndFlags(payload);

          const flagToContent = parseFlags(flags);
          const allowFlag = flagToContent.a;
          const denyFlag = flagToContent.d;
          const removeAllowFlag = flagToContent.ra;
          const removeDenyFlag = flagToContent.rd;

          const allowList = allowFlag ? splitWithSpace(allowFlag) : [];
          const denyList = denyFlag ? splitWithSpace(denyFlag) : [];
          const removeAllowList = removeAllowFlag ? splitWithSpace(removeAllowFlag) : [];
          const removeDenyList = removeDenyFlag ? splitWithSpace(removeDenyFlag) : [];

          const serverAcl = await getState<ServerAclContent>(StateEvent.RoomServerAcl);

          const aclContent: ServerAclContent = {
            allow: serverAcl?.allow ? [...serverAcl.allow] : [],
            allow_ip_literals: serverAcl?.allow_ip_literals,
            deny: serverAcl?.deny ? [...serverAcl.deny] : [],
          };

          allowList.forEach((servername) => {
            if (!Array.isArray(aclContent.allow) || aclContent.allow.includes(servername)) return;
            aclContent.allow.push(servername);
          });
          denyList.forEach((servername) => {
            if (!Array.isArray(aclContent.deny) || aclContent.deny.includes(servername)) return;
            aclContent.deny.push(servername);
          });

          aclContent.allow = aclContent.allow?.filter(
            (servername) => !removeAllowList.includes(servername)
          );
          aclContent.deny = aclContent.deny?.filter(
            (servername) => !removeDenyList.includes(servername)
          );

          aclContent.allow?.sort();
          aclContent.deny?.sort();

          await setState(StateEvent.RoomServerAcl, aclContent);
        },
      },
      [Command.Poll]: {
        name: Command.Poll,
        description: 'Create a poll',
        exe: async () => undefined,
      },
    };

    // A command that fails says so, instead of failing where nobody looks.
    (Object.keys(record) as Command[]).forEach((name) => {
      const { exe } = record[name];
      record[name].exe = (payload) => exe(payload).catch((error) => fail(`/${name} failed`, error));
    });
    return record;
  }, [command, account, rooms, roomId, navigateRoom, pushNotice]);

  return commands;
};
