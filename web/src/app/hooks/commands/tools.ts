import type { RunCommand } from '../../../backend/hooks';
import type { Rooms } from '../../state/rooms';
import type { usePushNotice } from '../useNotice';
import type { useRoomNavigate } from '../useRoomNavigate';

/** What a command works with: the room it was typed in, and the account that typed it. */
export type Tools = {
  account: string;
  roomId: string;
  command: RunCommand;
  rooms: Rooms;
  /** The rooms that are direct chats, by the person they are with, as they are now. */
  readDirects: () => Record<string, unknown> | undefined;
  openRoom: ReturnType<typeof useRoomNavigate>['navigateRoom'];
  notify: ReturnType<typeof usePushNotice>;
};

/** Runs a command for what was typed after its name; it rejects with why it failed. */
export type Run = (tools: Tools, payload: string) => Promise<unknown>;

/** A failure whose words say it all: the command's name does not stand before them. */
export class OwnWords extends Error {}
