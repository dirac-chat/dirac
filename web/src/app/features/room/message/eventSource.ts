import type { RunCommand } from '../../../../backend/hooks';
import type { EventItem } from '../../../../backend/protocol.gen';

type SourceEvent = {
  event_id?: string;
  type: string;
  unsigned?: { redacted_because?: unknown };
};

const sourceOf = (effective?: SourceEvent, original?: SourceEvent) => {
  if (
    original?.type === 'm.room.encrypted' &&
    effective &&
    effective.type !== original.type &&
    !original.unsigned?.redacted_because
  ) {
    return { '<== DECRYPTED_EVENT ==>': effective, '<== ORIGINAL_EVENT ==>': original };
  }
  return original ?? effective;
};

async function roomEventSource(command: RunCommand, roomId: string, item: EventItem) {
  const { eventId } = item;
  if (!eventId) return { notice: 'This local event has no server source yet.', localEvent: item };

  if (item.body.t === 'utd') {
    const { cause } = item.body;
    const details = await command('event.decryptionInfo', { roomId, eventId }).catch(() => ({
      eventId,
      notice: 'Decryption details are unavailable.',
    }));
    return { ...details, timelineCause: cause };
  }

  const roomPath = `/rooms/${encodeURIComponent(roomId)}`;
  const encodedId = encodeURIComponent(eventId);
  const readEffective = (id: string): Promise<SourceEvent | undefined> =>
    command('event.raw', { roomId, eventId: id }).catch(() => undefined);
  const [effective, original] = await Promise.all([
    readEffective(eventId),
    command('raw.request', {
      method: 'GET',
      path: `/_matrix/client/v3${roomPath}/event/${encodedId}`,
    }).catch(() => undefined) as Promise<SourceEvent | undefined>,
  ]);
  const main = sourceOf(effective, original);
  if (!main) return { notice: 'Event source is unavailable.', localEvent: item };
  if (!item.edited) return main;

  const sources: Record<string, unknown> = { '<== MAIN_EVENT ==>': main };
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let from: string | undefined;
  do {
    // Each response supplies the next page’s cursor.
    // eslint-disable-next-line no-await-in-loop
    const page: { chunk?: SourceEvent[]; next_batch?: string } | undefined = await command(
      'raw.request',
      {
        method: 'GET',
        path: `/_matrix/client/v1${roomPath}/relations/${encodedId}/m.replace`,
        query: from ? [['from', from]] : undefined,
      }
    ).catch(() => undefined);
    if (!Array.isArray(page?.chunk)) {
      sources.notice = 'Replacement sources are unavailable from the homeserver.';
      break;
    }
    // Resolve the current page before asking for the next one.
    // eslint-disable-next-line no-await-in-loop
    const replacements = await Promise.all(
      page.chunk.map(async (replacement) =>
        replacement.type === 'm.room.encrypted' && replacement.event_id
          ? sourceOf(await readEffective(replacement.event_id), replacement)
          : replacement
      )
    );
    replacements.forEach((replacement, index) => {
      const replacementId = page.chunk?.[index]?.event_id;
      if (!replacementId || seen.has(replacementId)) return;
      seen.add(replacementId);
      sources[`<== REPLACEMENT_EVENT_${seen.size} ==>`] = replacement;
    });
    from = page.next_batch;
    if (from) {
      if (cursors.has(from)) break;
      cursors.add(from);
    }
  } while (from);

  if (seen.size === 0 && !sources.notice) {
    sources.notice = 'The homeserver returned no replacement sources.';
  }
  return sources;
}

export const readEventSource = async (command: RunCommand, roomId: string, item: EventItem) =>
  JSON.stringify(await roomEventSource(command, roomId, item), null, 2);
