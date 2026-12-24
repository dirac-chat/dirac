import type { Commands, JsonValue } from '../../backend/protocol.gen';

/** How long the thread of a message may take to be found before its room opens. */
const PATIENCE_MS = 1500;

type Relation = { rel_type?: unknown; event_id?: unknown };

const relationOf = (event: JsonValue): Relation => {
  const { content } = (event ?? {}) as { content?: { 'm.relates_to'?: Relation } };
  return content?.['m.relates_to'] ?? {};
};

/**
 * The thread a message is a reply in, by its root; undefined for one of the
 * room itself, and where that is not known within a moment. An edit is where
 * the message is that it edits. The relation of a message that cannot be read
 * is there all the same.
 */
export const threadOfMessage = async (
  read: (eventId: string) => Promise<Commands['event.raw']['result']>,
  eventId: string,
  patience = PATIENCE_MS
): Promise<string | undefined> => {
  const find = async (id: string, edit: boolean): Promise<string | undefined> => {
    const { rel_type: kind, event_id: target } = relationOf(await read(id));
    if (typeof target !== 'string') return undefined;
    if (kind === 'm.thread') return target;
    return kind === 'm.replace' && edit ? find(target, false) : undefined;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), patience);
  });
  try {
    return await Promise.race([find(eventId, true).catch(() => undefined), late]);
  } finally {
    clearTimeout(timer);
  }
};
