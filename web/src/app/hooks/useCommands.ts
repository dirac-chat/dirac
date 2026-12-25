import { useMemo, useRef } from 'react';
import { getMxIdServer, isRoomAlias, isRoomId, isServerName, isUserId } from '../utils/matrix';
import { readFlags } from '../utils/commandFlags';
import { forWords } from '../utils/commandWords';
import { isOnServer } from '../utils/isOnServer';
import { ServerRules, changeServerRules } from '../utils/serverAcl';
import { useRoomNavigate } from './useRoomNavigate';
import { usePushNotice } from './useNotice';
import { StateEvent } from '../../types/matrix/room';
import { splitWithSpace } from '../utils/common';
import { encryptionState } from '../features/create/draft';
import { rateLimited } from '../utils/rateLimited';
import { useAccount, useCommand } from '../../backend/hooks';
import { JsonValue } from '../../backend/protocol.gen';
import { useAccountDataContent, useRooms } from './useRooms';
import {
  MemberStateEvent,
  convertToDirectChat,
  convertToRoom,
  directChatIo,
} from '../utils/directChat';
import { historyShareDone, historyShareText, sendInvite } from '../state/historyShare';
import { homeserverStateReader } from '../utils/homeserverState';
import { cancelInvitations } from './cancelInvitations';
import { deleteMessages, MessagesPage } from './deleteMessages';

export const SHRUG = '¯\\_(ツ)_/¯';
export const TABLEFLIP = '(╯°□°)╯︵ ┻━┻';
export const UNFLIP = '┬─┬ノ( º_ºノ)';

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
  /** Answers, when it failed, what to tell the user of it. */
  exe: (payload: string) => Promise<string | undefined>;
};

/** A command's failure in words of its own. */
class CommandFailure extends Error {}

export type CommandRecord = Record<Command, CommandContent>;

type MemberEvent = MemberStateEvent;

type DirectContent = Record<string, string[]>;

const DIRECT = 'm.direct';

const USER = 'a user ID';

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

    // From the homeserver itself: what the sync brought can be behind.
    const readMember = homeserverStateReader(command);

    /** Who is in the room or invited from one of the servers; `everybody`, also who was before. */
    const serverMembers = async (servers: string[], everybody: boolean): Promise<string[]> => {
      if (servers.length === 0) return [];
      const events = (await command('room.getState', {
        roomId,
        type: StateEvent.RoomMember,
      })) as MemberEvent[];
      return events
        .filter(
          ({ content }) => everybody || !['ban', 'leave'].includes(content?.membership ?? 'leave')
        )
        .map((event) => event.state_key)
        .filter(
          (userId): userId is string =>
            typeof userId === 'string' && servers.some((server) => isOnServer(userId, server))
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
    const directIo = () =>
      directChatIo(
        {
          raw: (method, path) => raw(method, path),
          setAccountData: (type, content) =>
            command('account.setData', { type, content: content as JsonValue }),
        },
        roomId,
        account
      );

    const failure = (what: string, error: unknown) =>
      new CommandFailure(`${what}: ${error instanceof Error ? error.message : 'unknown error'}`);

    /**
     * Runs a command for the users named, and for those in the room from the
     * servers named: with `left`, also who left or is banned; with `self`,
     * also this account.
     */
    const forMembers = (
      typed: string,
      { left, self }: { left?: boolean; self?: boolean },
      run: (users: string[]) => Promise<unknown>
    ) =>
      forWords(
        typed,
        'a user ID or a server name',
        // Any single word could name a server: it is more likely a user's name.
        (word) =>
          isUserId(word) || (isServerName(word) && (/[.:]/.test(word) || word === 'localhost')),
        async (words) => {
          const servers = words.filter((word) => !isUserId(word));
          const members = (await serverMembers(servers, !!left)).filter(
            (userId) => self || userId !== account
          );
          const users = [...new Set([...words.filter(isUserId), ...members])];
          if (users.length > 0) await run(users);
          const empty = servers.filter((server) => !members.some((id) => isOnServer(id, server)));
          if (empty.length > 0) throw new Error(`nobody else here is from ${empty.join(', ')}`);
        }
      );

    /** Says for whom of the users a command failed, and why, if for any. */
    const refused = (userIds: string[], failures: { item: string; error: unknown }[]) => {
      if (failures.length === 0) return;
      const { error } = failures[0];
      const why = error instanceof Error ? error.message : 'unknown error';
      const whom = failures.map(({ item }) => item).join(', ');
      throw new Error(userIds.length > 1 ? `${why} (${whom})` : why);
    };

    /** Opens the direct chat with a user, or makes one with all of them. */
    const startDm = async (userIds: string[]) => {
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
          initial_state: [encryptionState()],
        },
      });
      navigateRoom(result.roomId);
    };

    const record: Record<Command, Omit<CommandContent, 'exe'> & { exe: CommandExe }> = {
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
        description: 'Start a direct chat. For example, /startdm userId1',
        exe: async (payload) => {
          await forWords(
            payload,
            "another user's ID",
            (id) => isUserId(id) && id !== account,
            startDm
          );
        },
      },
      [Command.Join]: {
        name: Command.Join,
        description: 'Join rooms by address. For example, /join address1 address2',
        exe: async (payload) => {
          await forWords(
            payload,
            'a room address',
            (word) => isRoomId(word) || isRoomAlias(word),
            (addresses) =>
              Promise.all(
                addresses.map((idOrAlias) => command('room.join', { idOrAlias, via: [] }))
              )
          );
        },
      },
      [Command.Leave]: {
        name: Command.Leave,
        description: 'Leave this room, or specify room IDs to leave other rooms.',
        exe: async (payload) => {
          if (payload.trim() === '') {
            await command('room.leave', { roomId });
            return;
          }
          await forWords(payload, 'a room ID', isRoomId, (ids) =>
            Promise.all(ids.map((id) => command('room.leave', { roomId: id })))
          );
        },
      },
      [Command.Invite]: {
        name: Command.Invite,
        description: 'Invite people to this room. For example, /invite userId1 userId2 [-r reason]',
        exe: async (payload) => {
          const { content, flags } = readFlags(payload, ['r']);
          const reason = flags.r;
          await forWords(content, USER, isUserId, (users) =>
            Promise.all(
              users.map(async (userId) => {
                // Their profile offers to try again.
                const history = await sendInvite(
                  account,
                  roomId,
                  userId,
                  async () => (await command('room.invite', { roomId, userId, reason })).history
                );
                // The invite stands; say what became of the room's earlier
                // messages when they did not all go with it.
                if (history && !historyShareDone(history)) {
                  pushNotice(`${userId} is invited. ${historyShareText(history, userId)}`, 'error');
                }
              })
            )
          );
        },
      },
      [Command.DisInvite]: {
        name: Command.DisInvite,
        description:
          'Cancel pending invitations to this room. For example, /disinvite userId1 userId2 [-r reason]',
        exe: async (payload) => {
          const { content, flags } = readFlags(payload, ['r']);
          const reason = flags.r;
          await forWords(content, USER, isUserId, async (users) => {
            const { leftAlone, failures } = await cancelInvitations(
              users,
              (userId) => readMember(roomId, StateEvent.RoomMember, userId),
              (userId) => command('room.kick', { roomId, userId, reason })
            );
            if (leftAlone.length > 0) pushNotice(leftAlone.join(' '), 'error');
            refused(users, failures);
          });
        },
      },
      [Command.Kick]: {
        name: Command.Kick,
        description:
          'Kick users by user ID or server name. For example, /kick userId1 userId2 servername [-r reason]',
        exe: async (payload) => {
          const { content, flags } = readFlags(payload, ['r']);
          const reason = flags.r;
          await forMembers(content, {}, async (users) =>
            refused(
              users,
              await rateLimited(users, (userId) => command('room.kick', { roomId, userId, reason }))
            )
          );
        },
      },
      [Command.Ban]: {
        name: Command.Ban,
        description:
          'Ban users by user ID or server name. For example, /ban userId1 userId2 servername [-r reason]',
        exe: async (payload) => {
          const { content, flags } = readFlags(payload, ['r']);
          const reason = flags.r;
          await forMembers(content, { left: true }, async (users) =>
            refused(
              users,
              await rateLimited(users, (userId) => command('room.ban', { roomId, userId, reason }))
            )
          );
        },
      },
      [Command.UnBan]: {
        name: Command.UnBan,
        description: 'Unban users from this room. For example, /unban userId1 userId2',
        exe: async (payload) => {
          await forWords(payload, USER, isUserId, (users) =>
            Promise.all(users.map((userId) => command('room.unban', { roomId, userId })))
          );
        },
      },
      [Command.Ignore]: {
        name: Command.Ignore,
        description: 'Block users. For example, /ignore userId1 userId2',
        exe: async (payload) => {
          await forWords(payload, USER, isUserId, (userIds) => command('user.ignore', { userIds }));
        },
      },
      [Command.UnIgnore]: {
        name: Command.UnIgnore,
        description: 'Unblock users. For example, /unignore userId1 userId2',
        exe: async (payload) => {
          await forWords(payload, USER, isUserId, (userIds) =>
            command('user.unignore', { userIds })
          );
        },
      },
      [Command.MyRoomNick]: {
        name: Command.MyRoomNick,
        description: 'Change your display name in this room.',
        exe: async (payload) => {
          const nick = payload.trim();
          if (nick === '') throw new Error('enter a display name');
          const content = await getState<Record<string, unknown>>(StateEvent.RoomMember, account);
          if (!content) throw new CommandFailure('Could not read your membership in this room.');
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
            throw new CommandFailure(
              'Usage: /myroomavatar mxc://… to set, or /myroomavatar to revert to your account avatar.'
            );
          }

          const content = await getState<Record<string, unknown>>(StateEvent.RoomMember, account);
          if (!content) throw new CommandFailure('Could not read your membership in this room.');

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
            throw failure("Couldn't update your room avatar", err);
          }
        },
      },
      [Command.ConvertToDm]: {
        name: Command.ConvertToDm,
        description: 'Mark this room as a direct chat for your account',
        exe: async () => {
          await convertToDirectChat(directIo(), roomId, account);
        },
      },
      [Command.ConvertToRoom]: {
        name: Command.ConvertToRoom,
        description: 'Remove this room from your direct chats',
        exe: async () => {
          await convertToRoom(directIo(), roomId);
        },
      },
      [Command.Delete]: {
        name: Command.Delete,
        description:
          'Delete messages by user or server. For example, /delete userId1 servername -past 1d|2h|5m|30s [-t m.room.message] [-r spam]',
        exe: async (payload) => {
          const { content, flags } = readFlags(payload, ['past', 't', 'r']);
          const reason = flags.r;
          const pastContent = flags.past ?? '';
          const msgTypeContent = flags.t;
          const messageTypes: string[] = msgTypeContent ? splitWithSpace(msgTypeContent) : [];

          const ts = parseTimestampFlag(pastContent);
          if (!ts) throw new Error('specify how far back to delete messages, for example -past 2h');

          await forMembers(content, { left: true, self: true }, async (users) => {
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

            const { asked, failures } = await deleteMessages(
              context.start,
              users,
              messageTypes,
              async (token) =>
                (await raw('GET', `${roomPath}/messages`, [
                  ['from', token],
                  ['dir', 'f'],
                  ['limit', '20'],
                ])) as MessagesPage,
              redact
            ).catch((error) => {
              throw failure("Couldn't finish deleting messages", error);
            });
            if (failures.length > 0)
              throw failure(
                `${failures.length} of ${asked} messages could not be deleted`,
                failures[0].error
              );
          });
        },
      },
      [Command.Acl]: {
        name: Command.Acl,
        description:
          'Manage server access control list. Example /acl [-a servername1] [-d servername2] [-ra servername1] [-rd servername2]',
        exe: async (payload) => {
          const { flags } = readFlags(payload, ['a', 'd', 'ra', 'rd']);
          const servers = (list: string | undefined) => (list ? splitWithSpace(list) : []);

          await setState(
            StateEvent.RoomServerAcl,
            changeServerRules(
              await getState<ServerRules>(StateEvent.RoomServerAcl),
              {
                allow: servers(flags.a),
                deny: servers(flags.d),
                removeAllow: servers(flags.ra),
                removeDeny: servers(flags.rd),
              },
              getMxIdServer(account) ?? account
            )
          );
        },
      },
      [Command.Poll]: {
        name: Command.Poll,
        description: 'Create a poll',
        exe: async () => undefined,
      },
    };

    // A command that fails says so, instead of failing where nobody looks.
    return Object.fromEntries(
      Object.entries(record).map(([name, { exe, ...rest }]) => [
        name,
        {
          ...rest,
          exe: (payload: string) =>
            exe(payload).then(
              () => undefined,
              (error) =>
                (error instanceof CommandFailure ? error : failure(`/${name} failed`, error))
                  .message
            ),
        },
      ])
    ) as CommandRecord;
  }, [command, account, rooms, roomId, navigateRoom, pushNotice]);

  return commands;
};
