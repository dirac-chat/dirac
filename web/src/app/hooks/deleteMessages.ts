import { rateLimited } from '../utils/rateLimited';

export type MessagesPage = {
  end?: string;
  chunk?: {
    event_id: string;
    type: string;
    sender: string;
    /** Only the events that make up the room have one. */
    state_key?: string;
    unsigned?: { redacted_because?: unknown };
  }[];
};

/** What people send into a room, with the names polls had before they were in the specification. */
const SENT = new Set([
  'm.room.message',
  'm.room.encrypted',
  'm.sticker',
  'm.reaction',
  ...['m.poll', 'org.matrix.msc3381.poll'].flatMap((poll) => [
    `${poll}.start`,
    `${poll}.response`,
    `${poll}.end`,
  ]),
]);

/**
 * Deletes what the users sent from `start` on; gives how many events that
 * were, and which failed. Without `messageTypes` it is what people send, never
 * what makes up the room, such as its name or who is in it.
 */
export const deleteMessages = async (
  start: string | undefined,
  users: string[],
  messageTypes: string[],
  readPage: (token: string) => Promise<MessagesPage>,
  redact: (eventId: string) => Promise<unknown>
): Promise<{ asked: number; failures: { item: string; error: unknown }[] }> => {
  const seen = new Set<string>();
  const failures: { item: string; error: unknown }[] = [];
  let asked = 0;
  let token = start;
  while (token) {
    if (seen.has(token)) throw new Error('the server repeated a history page');
    seen.add(token);

    // eslint-disable-next-line no-await-in-loop
    const page = await readPage(token);
    const eventIds = (page.chunk ?? [])
      .filter(
        (event) =>
          (messageTypes.length === 0
            ? event.state_key === undefined && SENT.has(event.type)
            : messageTypes.includes(event.type)) &&
          users.includes(event.sender) &&
          event.unsigned?.redacted_because === undefined
      )
      .map((event) => event.event_id);

    // eslint-disable-next-line no-await-in-loop
    failures.push(...(await rateLimited(eventIds, redact)));
    asked += eventIds.length;
    token = page.end;
  }
  return { asked, failures };
};
