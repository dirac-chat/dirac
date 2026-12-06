import { rateLimited } from '../utils/rateLimited';

export type MessagesPage = {
  end?: string;
  chunk?: {
    event_id: string;
    type: string;
    sender: string;
    unsigned?: { redacted_because?: unknown };
  }[];
};

export const deleteMessages = async (
  start: string | undefined,
  users: string[],
  messageTypes: string[],
  readPage: (token: string) => Promise<MessagesPage>,
  redact: (eventId: string) => Promise<unknown>
): Promise<void> => {
  const seen = new Set<string>();
  let token = start;
  while (token) {
    if (seen.has(token)) throw new Error('the server repeated a history page');
    seen.add(token);

    // eslint-disable-next-line no-await-in-loop
    const page = await readPage(token);
    const eventIds = (page.chunk ?? [])
      .filter(
        (event) =>
          (messageTypes.length === 0 || messageTypes.includes(event.type)) &&
          users.includes(event.sender) &&
          event.unsigned?.redacted_because === undefined
      )
      .map((event) => event.event_id);

    // eslint-disable-next-line no-await-in-loop
    await rateLimited(eventIds, redact);
    token = page.end;
  }
};
