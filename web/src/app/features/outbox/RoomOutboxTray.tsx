import React, { useCallback, useMemo, useRef } from 'react';
import { useAtomValue, useStore } from 'jotai';
import classNames from 'classnames';
import { Badge, Box, Icon, IconButton, Icons, ProgressBar, Scroll, Text, percent } from 'folds';

import * as css from './RoomOutboxTray.css';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useObjectURL } from '../../hooks/useObjectURL';
import {
  MediaOutboxEntry,
  OutboxEntry,
  TextOutboxEntry,
  cancelOutboxEntry,
  outboxAtom,
  resendTextEntry,
  resumeOutboxEntry,
  roomOutboxAtomFamily,
} from '../../state/outbox';
import { useConnected } from '../../state/hooks/connectionState';
import { TUploadItem, roomUploadAtomFamily } from '../../state/room/roomInputDrafts';
import { UploadStatus, createUploadFamilyObserverAtom } from '../../state/upload';
import { TUploadContent } from '../../utils/matrix';
import { getFileTypeIcon } from '../../utils/common';

const MAX_THUMBS = 4;
const DAY_MS = 24 * 60 * 60 * 1000;

const fileName = (file: TUploadContent): string => ('name' in file ? file.name : 'Attachment');

/**
 * Entries restored from a previous session show their age once they are over a
 * day old (see docs/sending.md, Restore after restart) — they are still
 * resumable, but the user should know how stale the content is before sending
 * it.
 */
const entryAge = (createdAt: number): string | undefined => {
  const elapsed = Date.now() - createdAt;
  if (elapsed < DAY_MS) return undefined;
  const days = Math.floor(elapsed / DAY_MS);
  return days > 1 ? `${days} days ago` : 'yesterday';
};

/**
 * One tray serves both the main timeline and every thread of the room (the
 * composer is shared), so an entry destined somewhere other than the view you
 * are looking at gets a tag — in both directions.
 */
const threadBadgeFor = (entry: OutboxEntry, threadRootId?: string): string | undefined => {
  if ((entry.threadId ?? null) === (threadRootId ?? null)) return undefined;
  return entry.threadId ? 'in thread' : 'in main chat';
};

type OutboxThumbProps = {
  item: TUploadItem;
};
function OutboxThumb({ item }: OutboxThumbProps) {
  const { originalFile, metadata } = item;
  const fileUrl = useObjectURL(originalFile);
  const spoiler = metadata.markedAsSpoiler;

  if (fileUrl && originalFile.type.startsWith('image')) {
    return (
      <img
        className={classNames(css.OutboxThumb, spoiler && css.OutboxSpoilerThumb)}
        src={fileUrl}
        alt={fileName(originalFile)}
      />
    );
  }
  if (fileUrl && originalFile.type.startsWith('video')) {
    return (
      // eslint-disable-next-line jsx-a11y/media-has-caption
      <video
        className={classNames(css.OutboxThumb, spoiler && css.OutboxSpoilerThumb)}
        src={fileUrl}
      />
    );
  }
  return (
    <Box className={css.OutboxThumbFile} shrink="No">
      <Icon size="100" src={getFileTypeIcon(Icons, originalFile.type)} />
    </Box>
  );
}

type OutboxEntryCardProps = {
  entry: MediaOutboxEntry;
  /**
   * Set when the entry belongs to a timeline other than the one being viewed —
   * a thread entry seen from the main chat, or a main-chat entry seen from a
   * thread. The composer (and so this tray) is shared between both views.
   */
  threadBadge?: string;
  /** Media only: a text entry has no composer snapshot to hand back. */
  onDiscard: (entry: MediaOutboxEntry) => void;
};
function OutboxEntryCard({ entry, threadBadge, onDiscard }: OutboxEntryCardProps) {
  const mx = useMatrixClient();
  const store = useStore();

  // `entry.items` is frozen at submit time, so this atom is created once.
  const uploadsAtom = useMemo(
    () =>
      createUploadFamilyObserverAtom(
        roomUploadAtomFamily,
        entry.items.map((item) => item.file)
      ),
    [entry.items]
  );
  const uploads = useAtomValue(uploadsAtom);

  const progress = uploads.reduce(
    (acc, upload) => {
      acc.total += upload.file.size;
      if (upload.status === UploadStatus.Loading) {
        acc.loaded += upload.progress.loaded;
      }
      if (upload.status === UploadStatus.Success) {
        acc.loaded += upload.file.size;
      }
      return acc;
    },
    { loaded: 0, total: 0 }
  );
  const uploaded = uploads.filter((upload) => upload.status === UploadStatus.Success).length;
  const failed = entry.status === 'failed';
  // Restored from a previous session and paused: nothing is in flight, and
  // nothing will be until the user presses Resume.
  const interrupted = entry.status === 'interrupted';
  const done = entry.status === 'finishing' || entry.status === 'sending';
  const age = interrupted ? entryAge(entry.createdAt) : undefined;
  const loadedValue = done ? 1 : progress.loaded;
  const barValue = interrupted ? 0 : loadedValue;

  const statusText = (): string => {
    if (entry.status === 'waitingForConnection') return 'Waiting for connection…';
    if (entry.status === 'finishing') return 'Finishing…';
    if (entry.status === 'sending') return 'Sending…';
    return `Uploading ${Math.min(uploaded + 1, uploads.length)} of ${uploads.length}… ${Math.round(
      percent(0, progress.total, progress.loaded)
    )}%`;
  };

  const handleDiscard = useCallback(() => {
    cancelOutboxEntry(mx, store, entry);
    onDiscard(entry);
  }, [mx, store, entry, onDiscard]);

  const handleRetry = useCallback(() => {
    resumeOutboxEntry(store, entry);
  }, [store, entry]);

  const thumbs = entry.items.slice(0, MAX_THUMBS);

  return (
    <div className={classNames(css.OutboxCard, (failed || interrupted) && css.OutboxCardFailed)}>
      <div className={css.OutboxCardRow}>
        <Box className={css.OutboxThumbs} shrink="No">
          {thumbs.map((item) => (
            <OutboxThumb key={item.id} item={item} />
          ))}
          {entry.items.length > thumbs.length && (
            <Box className={css.OutboxThumbFile} shrink="No">
              <Text size="L400">{`+${entry.items.length - thumbs.length}`}</Text>
            </Box>
          )}
        </Box>
        <Box className={css.OutboxCaption} direction="Column">
          <Text size="T200" truncate>
            {entry.caption?.body || entry.items.map((item) => fileName(item.file)).join(', ')}
          </Text>
        </Box>
        {threadBadge && (
          <Badge variant="Secondary" fill="Soft" radii="Pill">
            <Text size="L400">{threadBadge}</Text>
          </Badge>
        )}
        <IconButton
          onClick={handleDiscard}
          aria-label="Cancel message"
          variant="SurfaceVariant"
          radii="Pill"
          size="300"
        >
          <Icon src={Icons.Cross} size="100" />
        </IconButton>
      </div>
      <ProgressBar
        variant={failed ? 'Critical' : 'Secondary'}
        size="300"
        min={0}
        max={done ? 1 : progress.total}
        // A resumed entry re-uploads from zero (HTTP uploads have no resume),
        // so an interrupted card never claims progress it does not have.
        value={barValue}
      />
      {interrupted && (
        <div className={css.OutboxStatus}>
          <Box alignItems="Center" gap="100" shrink="No">
            <Icon size="50" src={Icons.Pause} />
            <Text as="span" size="T200">
              {age ? `Interrupted — ${age}` : 'Interrupted'}
            </Text>
          </Box>
          <div className={css.OutboxActions}>
            <button className={css.OutboxAction} type="button" onClick={handleRetry}>
              <Text as="span" size="T200">
                Resume
              </Text>
            </button>
            <button className={css.OutboxAction} type="button" onClick={handleDiscard}>
              <Text as="span" size="T200">
                Remove
              </Text>
            </button>
          </div>
        </div>
      )}
      {!interrupted && failed && (
        <div className={classNames(css.OutboxStatus, css.OutboxFailedStatus)}>
          <Box alignItems="Center" gap="100" shrink="No">
            <Icon size="50" src={Icons.Warning} />
            <Text as="span" size="T200">
              {entry.error ? `Failed — ${entry.error}` : 'Failed'}
            </Text>
          </Box>
          <div className={css.OutboxActions}>
            <button className={css.OutboxAction} type="button" onClick={handleRetry}>
              <Text as="span" size="T200">
                Retry
              </Text>
            </button>
            <button className={css.OutboxAction} type="button" onClick={handleDiscard}>
              <Text as="span" size="T200">
                Remove
              </Text>
            </button>
          </div>
        </div>
      )}
      {!interrupted && !failed && (
        <div className={css.OutboxStatus}>
          <Text size="T200" priority="300">
            {statusText()}
          </Text>
        </div>
      )}
    </div>
  );
}

type OutboxTextCardProps = {
  entry: TextOutboxEntry;
  threadBadge?: string;
};
/**
 * A text message that was submitted in a previous session and never confirmed
 * (see docs/sending.md, Failed text messages). There is no upload and no
 * progress — just the message and the two ways out of it.
 */
function OutboxTextCard({ entry, threadBadge }: OutboxTextCardProps) {
  const mx = useMatrixClient();
  const store = useStore();
  const connected = useConnected();
  const age = entryAge(entry.createdAt);
  const body = typeof entry.content.body === 'string' ? entry.content.body : 'Message';
  // One retry per card. `aria-disabled` leaves the button clickable (so the
  // no-op below is load-bearing), and the removal is async enough that a double
  // click would otherwise reach `resendTextEntry` twice.
  const issuedRef = useRef(false);

  const handleRetry = useCallback(() => {
    // The same connection gate every other submission path has: sending while
    // disconnected only converts a recoverable journal record into an SDK-owned
    // failed echo.
    if (!connected) return;
    if (issuedRef.current) return;
    issuedRef.current = true;
    try {
      // Resent under the *original* transaction id: the homeserver dedupes by
      // (device, txnId), so if the first attempt did reach it before we went
      // away, this resolves to the same event instead of double-posting.
      resendTextEntry(mx, entry).catch(() => {
        // The SDK owns the local echo from here: a repeat failure surfaces as
        // the in-timeline failed message, and the journal record
        // survives untouched for the next restart.
      });
    } catch {
      // `room.addPendingEvent` throws *synchronously* on a txn id the room
      // already knows about — and so does a send into a room the client no
      // longer has. Nothing was handed to the SDK, so the card has to stay:
      // removing it here would lose the only copy of the message the user can
      // still see.
      issuedRef.current = false;
      return;
    }
    // Only once the send call returned: the SDK now owns a local echo, the
    // timeline is already showing the message, and keeping the card would
    // double it.
    store.set(outboxAtom, { type: 'REMOVE', id: entry.id });
  }, [mx, store, entry, connected]);

  const handleDelete = useCallback(() => {
    cancelOutboxEntry(mx, store, entry);
  }, [mx, store, entry]);

  return (
    <div className={classNames(css.OutboxCard, css.OutboxCardFailed)}>
      <div className={css.OutboxCardRow}>
        <Box className={css.OutboxCaption} direction="Column">
          <Text size="T200" truncate>
            {body}
          </Text>
        </Box>
        {threadBadge && (
          <Badge variant="Secondary" fill="Soft" radii="Pill">
            <Text size="L400">{threadBadge}</Text>
          </Badge>
        )}
        <IconButton
          onClick={handleDelete}
          aria-label="Delete message"
          variant="SurfaceVariant"
          radii="Pill"
          size="300"
        >
          <Icon src={Icons.Cross} size="100" />
        </IconButton>
      </div>
      <div className={classNames(css.OutboxStatus, css.OutboxFailedStatus)}>
        <Box alignItems="Center" gap="100" shrink="No">
          <Icon size="50" src={Icons.Warning} />
          <Text as="span" size="T200">
            {age ? `Not sent — ${age}` : 'Not sent'}
          </Text>
        </Box>
        <div className={css.OutboxActions}>
          <button
            className={css.OutboxAction}
            type="button"
            // `aria-disabled` rather than `disabled`, as on the composer's send
            // button: the control stays focusable and announced, and
            // `handleRetry` is already a no-op while offline.
            aria-disabled={!connected}
            onClick={handleRetry}
          >
            <Text as="span" size="T200">
              Retry
            </Text>
          </button>
          <button className={css.OutboxAction} type="button" onClick={handleDelete}>
            <Text as="span" size="T200">
              Delete
            </Text>
          </button>
        </div>
      </div>
    </div>
  );
}

type RoomOutboxTrayProps = {
  roomId: string;
  threadRootId?: string;
  /**
   * Cheap undo: hands the cancelled entry's composer text and reply back. Only
   * the media cards call it — a text entry carries a built event, not a draft.
   */
  onRestoreEntry: (entry: MediaOutboxEntry) => void;
};
/**
 * The in-flight attachment messages of a room, anchored between the timeline
 * and the composer. Rendered in `RoomInput`'s root div, which the timeline's
 * composer-resize observer already watches — so the timeline re-pins to bottom
 * as cards appear and go without any new scroll plumbing.
 */
export function RoomOutboxTray({ roomId, threadRootId, onRestoreEntry }: RoomOutboxTrayProps) {
  const entries = useAtomValue(roomOutboxAtomFamily(roomId));

  if (entries.length === 0) return null;

  return (
    <div className={css.OutboxTray}>
      <Scroll className={css.OutboxTrayScroll} size="300" hideTrack visibility="Hover">
        <div className={css.OutboxTrayContent}>
          {entries.map((entry) =>
            entry.kind === 'text' ? (
              <OutboxTextCard
                key={entry.id}
                entry={entry}
                threadBadge={threadBadgeFor(entry, threadRootId)}
              />
            ) : (
              <OutboxEntryCard
                key={entry.id}
                entry={entry}
                // Badge in both directions: a thread entry seen from main, and a
                // main-timeline entry seen from a thread view.
                threadBadge={threadBadgeFor(entry, threadRootId)}
                onDiscard={onRestoreEntry}
              />
            )
          )}
        </div>
      </Scroll>
    </div>
  );
}
