import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element';
import { Chip, Header, Icon, Icons, Scroll, Text } from 'folds';
import type { FileBeingRead, TUploadItem } from '../../state/room/roomInputDrafts';
import { FileCard, ReadingCard, type CardActions } from './FileCard';
import { isUploadItemDragData } from './reorder';
import * as css from './FileBoard.css';

/** Most files are read in less: what goes again at once is not worth showing. */
const SHOWN_READING_MS = 300;

/** The files that take long to read, or all when the person waits for them. */
const useSlowReads = (reading: FileBeingRead[], isAwaited: boolean): FileBeingRead[] => {
  const [slow, setSlow] = useState<ReadonlySet<string>>(new Set());
  const ids = reading.map(({ id }) => id).join(' ');
  useEffect(() => {
    if (!ids) return undefined;
    const timer = window.setTimeout(() => setSlow(new Set(ids.split(' '))), SHOWN_READING_MS);
    return () => window.clearTimeout(timer);
  }, [ids]);
  return isAwaited ? reading : reading.filter(({ id }) => slow.has(id));
};

type FileBoardProps = Omit<CardActions, 'onRemove'> & {
  items: TUploadItem[];
  /** Files that are not ready to stand among the others yet. */
  reading: FileBeingRead[];
  /** Whether a message waits to go out with them. */
  isAwaited: boolean;
  limit: number | undefined;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  canSend: boolean;
  onSend: () => void;
  onRemove: (ids: string[]) => void;
};

/** The files that go with the next message, over the message box. */
export function FileBoard({
  items,
  reading,
  isAwaited,
  limit,
  isOpen,
  onOpenChange,
  canSend,
  onSend,
  onRemove,
  ...actions
}: FileBoardProps) {
  const slow = useSlowReads(reading, isAwaited);
  const count = items.length + slow.length;
  const scrollRef = useRef<HTMLDivElement>(null);

  // The newest files are in sight as they come.
  const shown = useRef(0);
  useLayoutEffect(() => {
    const list = scrollRef.current;
    if (list && count > shown.current) list.scrollTop = list.scrollHeight;
    shown.current = count;
  }, [count]);

  const isListed = isOpen && count > 0;
  useEffect(() => {
    const element = scrollRef.current;
    if (!isListed || !element) return undefined;
    return autoScrollForElements({
      element,
      canScroll: ({ source }) => isUploadItemDragData(source.data),
    });
  }, [isListed]);

  if (count === 0) return null;
  const isNumbered = count > 1;
  return (
    <div className={css.Place}>
      <div className={css.Board} data-testid="upload-board">
        {isOpen && (
          <Scroll ref={scrollRef} size="300" hideTrack visibility="Hover">
            <div className={css.Cards}>
              {items.map((item, index) => (
                <FileCard
                  key={item.id}
                  item={item}
                  index={index}
                  count={items.length}
                  isNumbered={isNumbered}
                  limit={limit}
                  onRemove={(id) => onRemove([id])}
                  {...actions}
                />
              ))}
              {slow.map((one, index) => (
                <ReadingCard
                  key={one.id}
                  reading={one}
                  position={isNumbered ? items.length + index + 1 : undefined}
                  onRemove={() => onRemove([one.id])}
                />
              ))}
            </div>
          </Scroll>
        )}
        <Header className={css.Foot} size="400">
          <Text
            as="button"
            type="button"
            className={css.FootToggle}
            size="H6"
            aria-expanded={isOpen}
            onClick={() => onOpenChange(!isOpen)}
          >
            <Icon src={isOpen ? Icons.ChevronTop : Icons.ChevronRight} size="50" />
            Files
          </Text>
          <Chip
            type="button"
            variant="Primary"
            outlined
            radii="Pill"
            disabled={!canSend}
            after={<Icon src={Icons.Send} size="50" filled />}
            onClick={onSend}
          >
            <Text size="B300">Send</Text>
          </Chip>
          {isOpen && (
            <Chip
              type="button"
              variant="SurfaceVariant"
              radii="Pill"
              after={<Icon src={Icons.Cross} size="50" />}
              onClick={() => onRemove([...items, ...reading].map(({ id }) => id))}
            >
              <Text size="B300">{count > 1 ? 'Remove All' : 'Remove'}</Text>
            </Chip>
          )}
        </Header>
      </div>
    </div>
  );
}
