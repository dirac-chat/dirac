import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useState } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import classNames from 'classnames';
import { Badge, Box, Icon, IconButton, Icons, ProgressBar, Scroll, Spinner, Text } from 'folds';

import * as css from './RoomOutboxTray.css';
import { Announced } from '../../components/Announced';
import { useFilePreview } from '../../hooks/useFilePreview';
import { ACT, useMeantPress } from '../../hooks/useMeantPress';
import {
  MediaOutboxEntry,
  OutboxEntry,
  cancelOutboxEntry,
  isToBeSent,
  resumeOutboxEntry,
  roomOutboxAtomFamily,
  withdrawOutboxEntry,
} from '../../state/outbox';
import { TUploadItem, draftHoldsSomething } from '../../state/room/roomInputDrafts';
import { TUploadContent } from '../../utils/matrix';
import { getFileTypeIcon } from '../../utils/common';
import { outboxEntryVisibilityDelay } from './outboxVisibility';
import { timeLocaleClock } from '../../utils/time';
import { useTimeZone } from '../../state/preferences';

const MAX_THUMBS = 4;

const fileName = (file: TUploadContent): string => ('name' in file ? file.name : 'Attachment');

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
  const { preview, onError } = useFilePreview(originalFile);
  const spoiler = metadata.markedAsSpoiler;

  if (preview.state === 'image') {
    return (
      <img
        className={classNames(css.OutboxThumb, spoiler && css.OutboxSpoilerThumb)}
        src={preview.url}
        alt={fileName(originalFile)}
        onError={onError}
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
  /** An earlier entry of the room goes first. */
  waiting: boolean;
  /** The draft the message goes back to, and whether it holds something else. */
  draft: string;
  draftBusy: boolean;
  onRestore: (entry: MediaOutboxEntry) => boolean;
};
function OutboxEntryCard({
  entry,
  waiting,
  threadBadge,
  draft,
  draftBusy,
  onRestore,
}: OutboxEntryCardProps) {
  const store = useStore();
  const zone = useTimeZone();
  const failed = entry.status === 'failed';
  const withdrawn = entry.status === 'withdrawn';
  const parkedBusy = useAtomValue(
    useMemo(() => atom((get) => draftHoldsSomething(get, draft)), [draft])
  );
  const busy = draftBusy || parkedBusy;
  const waitId = useId();
  // Files the backend already has are in the timeline; the card is about the
  // rest.
  const left = entry.items.length - Math.min(entry.issued, entry.items.length);
  const { direct } = entry;
  const percent =
    direct && direct.total > 0 ? Math.floor((direct.loaded / direct.total) * 100) : undefined;

  const statusText = (): string => {
    if (waiting) return 'Waiting for the message above';
    if (entry.heldElsewhere) return 'Waiting for a message sent in another tab';
    if (entry.retryAt !== undefined) {
      const at = timeLocaleClock(entry.retryAt, zone);
      return `Upload interrupted, trying again at ${at}`;
    }
    if (direct) return percent === undefined ? 'Uploading…' : `Uploading ${percent}%`;
    if (entry.kind === 'text') return 'Sending…';
    if (left <= 1) return 'Preparing…';
    return `Preparing ${left} files…`;
  };

  // What closing the app does to it, when that is not "nothing".
  const closingNote = (): string | undefined => {
    if (direct) {
      return entry.journal === 'written'
        ? 'Too large to keep on this device: if Dirac closes, the upload starts over'
        : 'Too large to keep on this device: closing Dirac cancels it';
    }
    if (entry.journal === 'unwritten') return 'Keep Dirac open until this is sent';
    return undefined;
  };

  const failureText = (): string => {
    if (entry.failure === 'tooLarge') return 'Failed — too large for your homeserver';
    return entry.error ? `Failed — ${entry.error}` : 'Failed';
  };

  const handleDelete = useCallback(() => {
    cancelOutboxEntry(store, entry);
  }, [store, entry]);

  // What the user wrote goes back to its message box; where that holds
  // something else by now, it waits here instead, so that neither is lost
  // and the two are not mixed.
  const handleTakeBack = useCallback(() => {
    if (onRestore(entry)) cancelOutboxEntry(store, entry);
    else withdrawOutboxEntry(store, entry);
  }, [store, entry, onRestore]);

  const handleRetry = useCallback(() => {
    resumeOutboxEntry(store, entry);
  }, [store, entry]);

  const thumbs = entry.items.slice(0, MAX_THUMBS);

  return (
    <div
      className={classNames(css.OutboxCard, failed && css.OutboxCardFailed)}
      data-outbox-entry={entry.kind}
      // A failure is announced, not each percent on the way.
      aria-live={failed ? undefined : 'off'}
    >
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
        <div className={css.OutboxWords}>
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
          {!withdrawn && (
            <IconButton
              onClick={handleTakeBack}
              aria-label="Cancel message"
              variant="SurfaceVariant"
              radii="Pill"
              size="300"
            >
              <Icon src={Icons.Cross} size="100" />
            </IconButton>
          )}
        </div>
      </div>
      {withdrawn && (
        <div className={css.OutboxStatus}>
          <Text as="span" size="T200" priority="300" id={waitId}>
            {busy ? 'Not sent. Put it back once the message box is empty' : 'Not sent'}
          </Text>
          <div className={css.OutboxActions}>
            <button
              className={css.OutboxAction}
              type="button"
              aria-disabled={busy}
              aria-describedby={waitId}
              onClick={busy ? undefined : handleTakeBack}
            >
              <Text as="span" size="T200">
                Put back
              </Text>
            </button>
            <button className={css.OutboxAction} type="button" onClick={handleDelete} {...ACT}>
              <Text as="span" size="T200">
                Delete
              </Text>
            </button>
          </div>
        </div>
      )}
      {failed && (
        <div className={classNames(css.OutboxStatus, css.OutboxFailedStatus)}>
          <Box alignItems="Center" gap="100">
            <Icon size="50" src={Icons.Warning} />
            <Text as="span" size="T200" className={css.OutboxFailureText}>
              {failureText()}
            </Text>
          </Box>
          <div className={css.OutboxActions}>
            <button className={css.OutboxAction} type="button" onClick={handleRetry}>
              <Text as="span" size="T200">
                Retry
              </Text>
            </button>
            <button className={css.OutboxAction} type="button" onClick={handleTakeBack}>
              <Text as="span" size="T200">
                Remove
              </Text>
            </button>
          </div>
        </div>
      )}
      {!failed && !withdrawn && (
        <div className={css.OutboxStatus} data-outbox-state={direct ? 'uploading' : undefined}>
          <Box grow="Yes" direction="Column" gap="100">
            <Box alignItems="Center" gap="100">
              {!direct && <Spinner size="100" variant="Secondary" />}
              <Text size="T200" priority="300">
                {statusText()}
              </Text>
            </Box>
            {direct && (
              <ProgressBar
                variant="Secondary"
                size="300"
                min={0}
                max={direct.total > 0 ? direct.total : 1}
                value={direct.loaded}
              />
            )}
            {closingNote() && (
              <Text size="T200" priority="300">
                {closingNote()}
              </Text>
            )}
          </Box>
        </div>
      )}
    </div>
  );
}

type RoomOutboxTrayProps = {
  roomId: string;
  threadRootId?: string;
  /**
   * Cheap undo: hands the canceled entry's composer text, reply and files
   * back. Answers false when its draft holds something else.
   */
  onRestoreEntry: (entry: MediaOutboxEntry) => boolean;
  /** The draft an entry was written in, by its key. */
  draftOf: (entry: MediaOutboxEntry) => string;
  /** The draft of the message box below, and whether that holds something. */
  openDraft: string;
  openDraftBusy: boolean;
  onCardsChanged?: () => void;
};
/**
 * Shows sends that are taking a while, have failed, or were recovered.
 * Once the backend accepts a send, the timeline shows it. The timeline
 * watches the composer height and re-pins to the bottom as cards come and go.
 */
export function RoomOutboxTray({
  roomId,
  threadRootId,
  onRestoreEntry,
  draftOf,
  openDraft,
  openDraftBusy,
  onCardsChanged,
}: RoomOutboxTrayProps) {
  const entries = useAtomValue(roomOutboxAtomFamily(roomId));
  const [revealTick, setRevealTick] = useState(0);
  const now = Date.now();
  const visibleEntries: { entry: OutboxEntry; waiting: boolean }[] = [];
  let nextRevealAt = Infinity;

  entries.forEach((entry, index) => {
    const delay = outboxEntryVisibilityDelay(entry, now);
    if (delay === 0) {
      const waiting = entry.status === 'preparing' && entries.slice(0, index).some(isToBeSent);
      visibleEntries.push({ entry, waiting });
    } else {
      nextRevealAt = Math.min(nextRevealAt, now + delay);
    }
  });

  useEffect(() => {
    if (nextRevealAt === Infinity) return undefined;
    const timer = window.setTimeout(
      () => setRevealTick(revealTick + 1),
      Math.max(0, nextRevealAt - Date.now())
    );
    return () => window.clearTimeout(timer);
  }, [nextRevealAt, revealTick]);

  const visibleCardIds = visibleEntries.map(({ entry }) => entry.id).join('\n');
  // Keep the timeline anchored in the commit that inserts or removes a card.
  // Its resize observer runs after animation-frame callbacks.
  useLayoutEffect(() => {
    onCardsChanged?.();
  }, [onCardsChanged, visibleCardIds]);

  // "Delete" comes where "Remove" was, and the cards below one that goes move up.
  const onlyMeant = useMeantPress(visibleEntries.map(({ entry }) => `${entry.id} ${entry.status}`));

  return (
    // There without a card too: a send can fail before it has one. Another
    // room has its own, as what failed there before is not news.
    <Announced key={roomId} aria-atomic={false}>
      {visibleEntries.length > 0 && (
        <div className={css.OutboxTray} onClickCapture={onlyMeant}>
          <Scroll className={css.OutboxTrayScroll} size="300" hideTrack visibility="Hover">
            <div className={css.OutboxTrayContent}>
              {visibleEntries.map(({ entry, waiting }) => (
                <OutboxEntryCard
                  key={entry.id}
                  entry={entry}
                  waiting={waiting}
                  // Badge in both directions: a thread entry seen from main, and a
                  // main-timeline entry seen from a thread view.
                  threadBadge={threadBadgeFor(entry, threadRootId)}
                  draft={draftOf(entry)}
                  draftBusy={openDraftBusy && draftOf(entry) === openDraft}
                  onRestore={onRestoreEntry}
                />
              ))}
            </div>
          </Scroll>
        </div>
      )}
    </Announced>
  );
}
