/* eslint-disable no-console */
import { useEffect } from 'react';
import { useStore } from 'jotai';

import { useAccount, useBackend, useCommand } from '../../../backend/hooks';
import { Focus, JsonValue } from '../../../backend/protocol.gen';
import {
  MediaOutboxEntry,
  dropOutboxThumbnailClient,
  getOutboxThumbnailClient,
  outboxAtom,
} from '../../state/outbox';
import { MsgContent, buildOutboxSendContents } from '../../state/outbox/sends';
import { PreparedAttachment, prepareAttachment } from '../room/msgContent';

const errorMessage = (error: unknown, fallback: string): string => {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
};

/**
 * Takes the reply relation out of a content, for the backend to add: in a
 * thread it also needs the thread relation, which it builds around the reply.
 */
const splitReply = (content: MsgContent): { content: MsgContent; replyTo?: string } => {
  const relation = content['m.relates_to'] as
    | { 'm.in_reply_to'?: { event_id?: string } }
    | undefined;
  const replyTo = relation?.['m.in_reply_to']?.event_id;
  if (!replyTo || Object.keys(relation).length !== 1) return { content };
  const rest = { ...content };
  delete rest['m.relates_to'];
  return { content: rest, replyTo };
};

/**
 * Headless per-client driver for attachment messages. Mounted once (next to
 * `ShareTargetManager`), it prepares each submitted entry (file details,
 * blurhash, thumbnails) and hands its files, then its text, to the backend's
 * send queue, in order. From there the queue uploads, encrypts and sends,
 * across restarts, and the timeline shows each file with its progress.
 *
 * Entries of one room go one after the other, so their events keep the order
 * they were submitted in.
 */
export function OutboxManager() {
  const command = useCommand();
  const backend = useBackend();
  const account = useAccount();
  const ownUserId = account;
  const store = useStore();

  useEffect(() => {
    let disposed = false;
    // Entries being worked on, by ID.
    const running = new Set<string>();
    // The item IDs of every entry seen, for releasing their animated-thumbnail
    // jobs once the entry is gone.
    const known = new Map<string, string[]>();

    /**
     * The entry owned its items' animated-thumbnail jobs from submit onwards
     * (`RoomInput.handleRemoveUpload` does the same for staged items it drops),
     * so nothing else will ever cancel an unfinished job or drop a finished
     * result from the worker client.
     */
    const release = (entryId: string) => {
      const client = getOutboxThumbnailClient(entryId);
      (known.get(entryId) ?? []).forEach((itemId) => {
        client?.cancel(itemId);
        client?.forget(itemId);
      });
      known.delete(entryId);
      dropOutboxThumbnailClient(entryId);
    };

    const current = (id: string): MediaOutboxEntry | undefined =>
      store.get(outboxAtom).find((entry) => entry.id === id);

    const patchEntry = (id: string, patch: Partial<Omit<MediaOutboxEntry, 'id' | 'kind'>>) =>
      store.set(outboxAtom, { type: 'PATCH', id, patch });

    /** Hands one event of the entry to the backend. */
    const issue = async (
      entry: MediaOutboxEntry,
      content: MsgContent,
      prepared: PreparedAttachment | undefined,
      index: number
    ) => {
      const focus: Focus = entry.threadId ? { t: 'thread', rootId: entry.threadId } : { t: 'live' };
      const { content: body, replyTo } = splitReply(content);
      const item = entry.items[index];
      if (!prepared || !item) {
        await command('timeline.send', {
          roomId: entry.roomId,
          focus,
          content: body as JsonValue,
          replyTo,
        });
        return;
      }
      const { file } = item;
      const mimeType = file.type || 'application/octet-stream';
      const staged = await backend.stage(file, account);
      const { thumbnail } = prepared;
      const stagedThumbnail = thumbnail && (await backend.stage(thumbnail.blob, account));
      await command('timeline.sendAttachment', {
        roomId: entry.roomId,
        focus,
        file: staged,
        filename: (body.filename as string | undefined) ?? ('name' in file ? file.name : 'file'),
        mimeType,
        content: body as JsonValue,
        thumbnail:
          thumbnail && stagedThumbnail
            ? {
                file: stagedThumbnail,
                mimeType: thumbnail.mimeType,
                width: thumbnail.width,
                height: thumbnail.height,
              }
            : undefined,
        replyTo,
      });
    };

    const run = async (entry: MediaOutboxEntry) => {
      running.add(entry.id);
      try {
        const prepared = await Promise.all(
          entry.items.map((item) => prepareAttachment(item, getOutboxThumbnailClient(entry.id)))
        );
        const sends = buildOutboxSendContents(
          entry,
          prepared.map((attachment) => attachment.content),
          ownUserId
        );
        for (let index = entry.issued; index < sends.length; index += 1) {
          // Withdrawn meanwhile: what the backend has is in the timeline.
          if (disposed || !current(entry.id)) return;
          // eslint-disable-next-line no-await-in-loop
          await issue(entry, sends[index], prepared[index], index);
          patchEntry(entry.id, { issued: index + 1 });
        }
        if (!disposed) store.set(outboxAtom, { type: 'REMOVE', id: entry.id });
      } catch (error) {
        console.error('[Outbox] Could not hand an attachment over:', error);
        if (!disposed && current(entry.id)) {
          patchEntry(entry.id, {
            status: 'failed',
            error: errorMessage(error, 'Could not prepare the message'),
          });
        }
      } finally {
        running.delete(entry.id);
      }
    };

    const tick = () => {
      if (disposed) return;
      const entries = store.get(outboxAtom);
      const ids = new Set(entries.map((entry) => entry.id));
      Array.from(known.keys()).forEach((id) => {
        if (!ids.has(id)) release(id);
      });
      entries.forEach((entry, index) => {
        known.set(
          entry.id,
          entry.items.map((item) => item.id)
        );
        if (entry.status !== 'preparing' || running.has(entry.id)) return;
        // One entry of a room at a time, in submission order. A failed one
        // does not hold the ones after it.
        const blocked = entries.some(
          (other, otherIndex) =>
            otherIndex < index && other.roomId === entry.roomId && other.status !== 'failed'
        );
        if (blocked) return;
        run(entry).then(tick);
      });
    };

    const unsubEntries = store.sub(outboxAtom, tick);
    tick();

    return () => {
      disposed = true;
      unsubEntries();
      // Client swap, logout or unmount: what the backend does not have yet
      // goes with the session.
      Array.from(known.keys()).forEach(release);
      store.set(outboxAtom, { type: 'CLEAR' });
    };
  }, [command, backend, account, ownUserId, store]);

  return null;
}
