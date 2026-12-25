import { BackendError } from '../../../backend/client';
import type { JsonValue } from '../../../backend/protocol.gen';
import { StateEvent } from '../../../types/matrix/room';
import { readFlags } from '../../utils/commandFlags';
import { getMxIdServer, isRoomAlias, isRoomId } from '../../utils/matrix';
import { reasonOf } from '../../utils/reasonOf';
import { ServerRules, changeServerRules } from '../../utils/serverAcl';
import { eachWord } from './eachWord';
import { OwnWords, Run, Tools } from './tools';

export const join: Run = ({ command }, payload) =>
  eachWord(
    payload,
    'a room address',
    (word) => isRoomId(word) || isRoomAlias(word),
    (idOrAlias) => command('room.join', { idOrAlias, via: [] })
  );

export const leave: Run = ({ command, roomId }, payload) =>
  payload.trim()
    ? eachWord(payload, 'a room ID', isRoomId, (id) => command('room.leave', { roomId: id }))
    : command('room.leave', { roomId });

type Content = Record<string, JsonValue>;

/** The content of one of the room's state events; undefined when there is none. */
const readState = async (
  { command, roomId }: Tools,
  type: StateEvent,
  stateKey: string
): Promise<Content | undefined> => {
  const [event] = (await command('room.getState', { roomId, type, stateKey })) as ({
    content?: Content;
  } | null)[];
  return event?.content;
};

/** One's own membership in the room. What is written back has all of it but the change. */
const readOwnMembership = async (tools: Tools): Promise<Content> => {
  const own = await readState(tools, StateEvent.RoomMember, tools.account);
  if (!own) throw new OwnWords('Could not read your membership in this room.');
  return own;
};

const writeOwnMembership = ({ account, command, roomId }: Tools, content: Content) =>
  command('room.setState', { roomId, type: StateEvent.RoomMember, stateKey: account, content });

export const myRoomNick: Run = async (tools, payload) => {
  const displayname = payload.trim();
  if (!displayname) throw new Error('enter a display name');
  await writeOwnMembership(tools, { ...(await readOwnMembership(tools)), displayname });
};

/** The picture of the account, or nothing when it has none. */
const accountPicture = async ({ account, command }: Tools): Promise<string | undefined> => {
  try {
    const profile = (await command('raw.request', {
      method: 'GET',
      path: `/_matrix/client/v3/profile/${encodeURIComponent(account)}`,
    })) as { avatar_url?: unknown } | null;
    const picture = profile?.avatar_url;
    return typeof picture === 'string' && picture ? picture : undefined;
  } catch (error) {
    // No profile has no picture. One that could not be read may have one.
    if (error instanceof BackendError && error.errcode === 'M_NOT_FOUND') return undefined;
    throw error;
  }
};

const REVERTS = ['', 'reset', 'remove'];

export const myRoomAvatar: Run = async (tools, payload) => {
  const typed = payload.trim();
  const reverts = REVERTS.includes(typed);
  if (!reverts && !/^mxc:\/\/\S+$/.test(typed)) {
    throw new OwnWords(
      'Usage: /myroomavatar mxc://… to set, or /myroomavatar to revert to your account avatar.'
    );
  }
  try {
    const own = { ...(await readOwnMembership(tools)) };
    const picture = reverts ? await accountPicture(tools) : typed;
    if (picture) own.avatar_url = picture;
    else delete own.avatar_url;
    await writeOwnMembership(tools, own);
  } catch (error) {
    if (error instanceof OwnWords) throw error;
    throw new OwnWords(`Couldn't update your room avatar: ${reasonOf(error) || 'unknown error'}`);
  }
  tools.notify(
    reverts
      ? 'Reverted your avatar in this room to your account avatar.'
      : 'Updated your avatar in this room.',
    'success'
  );
};

export const acl: Run = async (tools, payload) => {
  const { account, command, roomId } = tools;
  const { flags } = readFlags(payload, ['a', 'd', 'ra', 'rd']);
  const named = (names = '') => names.split(/\s+/).filter(Boolean);
  const type = StateEvent.RoomServerAcl;
  const rules = await readState(tools, type, '');
  const changed: ServerRules = changeServerRules(
    rules,
    {
      allow: named(flags.a),
      deny: named(flags.d),
      removeAllow: named(flags.ra),
      removeDeny: named(flags.rd),
    },
    getMxIdServer(account) ?? ''
  );
  await command('room.setState', { roomId, type, stateKey: '', content: changed as JsonValue });
};
