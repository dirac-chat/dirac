import type { JsonValue } from '../../../backend/protocol.gen';
import { readFlags } from '../../utils/commandFlags';
import { forWords } from '../../utils/commandWords';
import { randomStr } from '../../utils/common';
import { reasonOf } from '../../utils/reasonOf';
import { MessagesPage, deleteMessages } from '../deleteMessages';
import { USER_OR_SERVER, isUserOrServer, peopleOf, throwEmpty } from './people';
import { OwnWords, Run, Tools } from './tools';

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** The time that long ago, as in `2h` or `1.5h`, in milliseconds. */
export const parseTimestampFlag = (input: string): number | undefined => {
  const [, amount, unit] = /^(\d+(?:\.\d+)?)([dhms])$/.exec(input) ?? [];
  return amount === undefined ? undefined : Date.now() - Number(amount) * UNITS[unit];
};

/** Asks the homeserver about the room, at an address below it. */
const askRoom = ({ command, roomId }: Tools) => {
  const base = (version: string) =>
    `/_matrix/client/${version}/rooms/${encodeURIComponent(roomId)}`;
  return {
    get: (version: string, path: string, query: [string, string][]) =>
      command('raw.request', { method: 'GET', path: `${base(version)}/${path}`, query }),
    put: (path: string, body: JsonValue) =>
      command('raw.request', { method: 'PUT', path: `${base('v3')}/${path}`, body }),
  };
};

export const deleteSent: Run = async (tools, payload) => {
  const { content, flags } = readFlags(payload, ['past', 't', 'r']);
  const since = parseTimestampFlag(flags.past ?? '');
  if (since === undefined) {
    throw new Error('specify how far back to delete messages, for example -past 2h');
  }
  const types = (flags.t ?? '').split(/\s+/).filter(Boolean);
  const room = askRoom(tools);

  await forWords(content, USER_OR_SERVER, isUserOrServer, async (words) => {
    const { people, empty } = await peopleOf(tools, words, () => true);
    if (people.length > 0) {
      const { event_id: eventId } = (await room.get('v1', 'timestamp_to_event', [
        ['ts', String(Math.floor(since))],
        ['dir', 'f'],
      ])) as { event_id: string };
      const { start } = (await room.get('v3', `context/${encodeURIComponent(eventId)}`, [
        ['limit', '0'],
      ])) as { start?: string };

      const { asked, failures } = await deleteMessages(
        start,
        people,
        types,
        async (from) =>
          (await room.get('v3', 'messages', [
            ['from', from],
            ['dir', 'f'],
            ['limit', '20'],
          ])) as MessagesPage,
        (id) =>
          room.put(
            `redact/${encodeURIComponent(id)}/${Date.now()}.${randomStr()}`,
            flags.r ? { reason: flags.r } : {}
          )
      ).catch((error: unknown) => {
        throw new OwnWords(
          `Couldn't finish deleting messages: ${reasonOf(error) || 'unknown error'}`
        );
      });
      if (failures.length > 0) {
        const why = reasonOf(failures[0].error) || 'unknown error';
        throw new OwnWords(`${failures.length} of ${asked} messages could not be deleted: ${why}`);
      }
    }
    throwEmpty(empty);
  });
};
