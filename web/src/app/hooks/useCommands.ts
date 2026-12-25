import { useMemo, useRef } from 'react';
import { useAccount, useCommand } from '../../backend/hooks';
import { reasonOf } from '../utils/reasonOf';
import { deleteSent } from './commands/deletion';
import { Command, DESCRIPTIONS } from './commands/descriptions';
import { PartlyDone } from './commands/eachWord';
import * as people from './commands/people';
import * as rooms from './commands/rooms';
import { OwnWords, Run, Tools } from './commands/tools';
import { usePushNotice } from './useNotice';
import { useRoomNavigate } from './useRoomNavigate';
import { useAccountDataContent, useRooms } from './useRooms';

export { parseTimestampFlag } from './commands/deletion';
export { Command } from './commands/descriptions';

/**
 * Runs a command for what was typed after its name. It never rejects: it
 * answers what to tell the user when it failed. When a part was done by then,
 * `onLeft` gets the words that are still to do.
 */
type CommandExe = (
  payload: string,
  onLeft?: (words: string) => void
) => Promise<string | undefined>;
export type CommandContent = { name: string; description: string; exe: CommandExe };
export type CommandRecord = Record<Command, CommandContent>;

/** What the message box does itself: how the words are sent, or the dialog for a poll. */
const byComposer: Run = async () => undefined;

const RUNS: Record<Command, Run> = {
  [Command.Me]: byComposer,
  [Command.Notice]: byComposer,
  [Command.Shrug]: byComposer,
  [Command.TableFlip]: byComposer,
  [Command.UnFlip]: byComposer,
  [Command.Poll]: byComposer,
  [Command.StartDm]: people.startDm,
  [Command.Join]: rooms.join,
  [Command.Leave]: rooms.leave,
  [Command.Invite]: people.invite,
  [Command.DisInvite]: people.disinvite,
  [Command.Kick]: people.kick,
  [Command.Ban]: people.ban,
  [Command.UnBan]: people.unban,
  [Command.Ignore]: people.ignore,
  [Command.UnIgnore]: people.unignore,
  [Command.MyRoomNick]: rooms.myRoomNick,
  [Command.MyRoomAvatar]: rooms.myRoomAvatar,
  [Command.ConvertToDm]: people.convertToDm,
  [Command.ConvertToRoom]: people.convertFromDm,
  [Command.Delete]: deleteSent,
  [Command.Acl]: rooms.acl,
};

const exeOf =
  (name: Command, tools: Tools): CommandExe =>
  async (payload, onLeft) => {
    try {
      await RUNS[name](tools, payload);
      return undefined;
    } catch (error) {
      if (error instanceof PartlyDone) onLeft?.(error.left);
      if (error instanceof OwnWords) return error.message;
      return `/${name} failed: ${reasonOf(error) || 'unknown error'}`;
    }
  };

/** The slash commands of a room. It has to be used within the room, whose notices it gives. */
export const useCommands = (roomId: string): CommandRecord => {
  const account = useAccount();
  const command = useCommand();
  const known = useRooms();
  const notify = usePushNotice();
  const { navigateRoom: openRoom } = useRoomNavigate();
  const directs = useRef<Record<string, unknown>>(undefined);
  directs.current = useAccountDataContent<Record<string, unknown>>('m.direct');

  return useMemo(() => {
    const readDirects = () => directs.current;
    const tools: Tools = { account, roomId, command, rooms: known, readDirects, openRoom, notify };
    const commands = Object.values(Command).map((name): [Command, CommandContent] => [
      name,
      { name, description: DESCRIPTIONS[name], exe: exeOf(name, tools) },
    ]);
    return Object.fromEntries(commands) as CommandRecord;
  }, [account, roomId, command, known, openRoom, notify]);
};
