import React, { useCallback } from 'react';
import { useAtomValue, useStore } from 'jotai';
import classNames from 'classnames';
import { Badge, Box, Icon, IconButton, Icons, Scroll, Spinner, Text } from 'folds';

import * as css from './RoomOutboxTray.css';
import { useObjectURL } from '../../hooks/useObjectURL';
import {
  MediaOutboxEntry,
  OutboxEntry,
  cancelOutboxEntry,
  resumeOutboxEntry,
  roomOutboxAtomFamily,
} from '../../state/outbox';
import { TUploadItem } from '../../state/room/roomInputDrafts';
import { TUploadContent } from '../../utils/matrix';
import { getFileTypeIcon } from '../../utils/common';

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
  onDiscard: (entry: MediaOutboxEntry) => void;
};
function OutboxEntryCard({ entry, threadBadge, onDiscard }: OutboxEntryCardProps) {
  const store = useStore();
  const failed = entry.status === 'failed';
  // Files the backend already has are in the timeline; the card is about the
  // rest.
  const left = entry.items.length - Math.min(entry.issued, entry.items.length);

  const statusText = (): string => {
    if (left <= 1) return 'Preparing…';
    return `Preparing ${left} files…`;
  };

  const handleDiscard = useCallback(() => {
    cancelOutboxEntry(store, entry);
    onDiscard(entry);
  }, [store, entry, onDiscard]);

  const handleRetry = useCallback(() => {
    resumeOutboxEntry(store, entry);
  }, [store, entry]);

  const thumbs = entry.items.slice(0, MAX_THUMBS);

  return (
    <div className={classNames(css.OutboxCard, failed && css.OutboxCardFailed)}>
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
      {failed && (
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
      {!failed && (
        <div className={css.OutboxStatus}>
          <Box alignItems="Center" gap="100">
            <Spinner size="100" variant="Secondary" />
            <Text size="T200" priority="300">
              {statusText()}
            </Text>
          </Box>
        </div>
      )}
    </div>
  );
}

type RoomOutboxTrayProps = {
  roomId: string;
  threadRootId?: string;
  /** Cheap undo: hands the cancelled entry's composer text and reply back. */
  onRestoreEntry: (entry: MediaOutboxEntry) => void;
};
/**
 * The attachment messages of a room that the page is still preparing, or
 * could not hand over, anchored between the timeline and the composer. Once
 * the backend has a file, the timeline shows it, with its upload's progress. Rendered in `RoomInput`'s root div, which the timeline's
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
          {entries.map((entry) => (
            <OutboxEntryCard
              key={entry.id}
              entry={entry}
              // Badge in both directions: a thread entry seen from main, and a
              // main-timeline entry seen from a thread view.
              threadBadge={threadBadgeFor(entry, threadRootId)}
              onDiscard={onRestoreEntry}
            />
          ))}
        </div>
      </Scroll>
    </div>
  );
}
