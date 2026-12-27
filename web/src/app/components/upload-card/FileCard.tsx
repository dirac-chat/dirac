import React, { KeyboardEvent, ReactNode, RefObject, useLayoutEffect, useRef } from 'react';
import { Chip, Icon, IconButton, Icons, Spinner, Text } from 'folds';
import { isKeyHotkey } from 'is-hotkey';
import type { FileBeingRead, TUploadItem } from '../../state/room/roomInputDrafts';
import { bytesToSize, getFileTypeIcon } from '../../utils/common';
import { getFileName } from '../../utils/fileName';
import { FilePicture, hasPicture } from './FilePicture';
import { fileLines, type FileLines } from './fileLines';
import { useCardDrag } from './useCardDrag';
import * as css from './FileBoard.css';

type HeadProps = {
  file: Blob;
  /** Its place in the order in which the files go; absent for the only one. */
  position?: number;
  onRemove: () => void;
  children?: ReactNode;
};

function CardHead({ file, position, onRemove, children }: HeadProps) {
  return (
    <div className={css.Head}>
      {position !== undefined && (
        <Text as="span" size="L400" className={css.Number} title="Position in the send order">
          {position}
        </Text>
      )}
      <Icon src={getFileTypeIcon(Icons, file.type)} />
      <Text className={css.Name} size="H6" truncate>
        {getFileName(file)}
      </Text>
      {children}
      <IconButton
        type="button"
        onClick={onRemove}
        aria-label="Cancel Upload"
        variant="SurfaceVariant"
        radii="Pill"
        size="300"
      >
        <Icon src={Icons.Cross} size="200" />
      </IconButton>
    </div>
  );
}

/** Stands for a file while it is being read. It can be taken off, also when that never ends. */
export function ReadingCard({
  reading: { file },
  position,
  onRemove,
}: {
  reading: FileBeingRead;
  position?: number;
  onRemove: () => void;
}) {
  return (
    <div className={css.Card} role="group" aria-label={getFileName(file)} aria-busy>
      <CardHead file={file} position={position} onRemove={onRemove} />
      <div className={css.Line}>
        <Spinner variant="Secondary" size="100" role="img" aria-label="Reading file…" />
      </div>
    </div>
  );
}

type Moves = {
  index: number;
  count: number;
  onMove: (index: number) => void;
  handleRef: RefObject<HTMLDivElement | null>;
};

/** Six square dots, by which a card is taken hold of. */
function GripIcon() {
  return (
    <>
      {[3, 10, 17].flatMap((y) =>
        [7, 13].map((x) => (
          <rect key={`${x} ${y}`} x={x} y={y} width={4} height={4} fill="currentColor" />
        ))
      )}
    </>
  );
}

/** The three ways to move a file: a button for each direction, and a handle. */
function MoveButtons({ index, count, onMove, handleRef }: Moves) {
  const upRef = useRef<HTMLButtonElement>(null);
  const downRef = useRef<HTMLButtonElement>(null);
  const isFirst = index === 0;
  const isLast = index === count - 1;
  /** The button that was pressed with the focus on it. */
  const pressed = useRef<HTMLButtonElement | null>(null);

  const move = (by: number) => {
    const { activeElement } = document;
    pressed.current = [upRef.current, downRef.current].find((one) => one === activeElement) ?? null;
    onMove(index + by);
  };

  // A button that is off at the end of the list leaves its focus to the other one.
  useLayoutEffect(() => {
    const button = pressed.current;
    pressed.current = null;
    if (button?.disabled) (button === upRef.current ? downRef : upRef).current?.focus();
  }, [index]);

  const onHandleKey = (evt: KeyboardEvent) => {
    const by = (isKeyHotkey('arrowup', evt) && -1) || (isKeyHotkey('arrowdown', evt) && 1);
    if (!by) return;
    evt.preventDefault();
    const next = index + by;
    if (next >= 0 && next < count) onMove(next);
  };

  const look = { type: 'button', variant: 'SurfaceVariant', radii: 'Pill', size: '300' } as const;
  return (
    <>
      <IconButton
        {...look}
        ref={upRef}
        onClick={() => move(-1)}
        disabled={isFirst}
        aria-label="Move up"
        title="Move up"
      >
        <Icon src={Icons.ChevronTop} size="200" />
      </IconButton>
      <IconButton
        {...look}
        ref={downRef}
        onClick={() => move(1)}
        disabled={isLast}
        aria-label="Move down"
        title="Move down"
      >
        <Icon src={Icons.ChevronBottom} size="200" />
      </IconButton>
      <IconButton
        {...look}
        // Firefox starts no drag on a button.
        as="div"
        role="button"
        tabIndex={0}
        ref={handleRef}
        className={css.Handle}
        onKeyDown={onHandleKey}
        aria-label="Drag to reorder"
        title="Drag to reorder, or focus and use the arrow keys"
      >
        <Icon src={GripIcon} size="200" />
      </IconButton>
    </>
  );
}

type LinesProps = { lines: FileLines; onTurnCompression: () => void; onCompress: () => void };

function CardLines({ lines, onTurnCompression, onCompress }: LinesProps) {
  const { size, waiting, compression, canCompressToSend, isAnimating, tooLarge } = lines;
  return (
    <>
      {size && (
        <Text size="T200" priority="300">
          {size}
        </Text>
      )}
      {waiting && (
        <div className={css.Line}>
          <Spinner variant="Secondary" size="100" />
          <Text size="T200" priority="300">
            {waiting}
          </Text>
        </div>
      )}
      {compression && (
        <div className={css.Line}>
          <Chip type="button" variant="Secondary" radii="Pill" onClick={onTurnCompression}>
            <Text size="B300">{compression.action}</Text>
          </Chip>
          <Text size="T200" priority="300">
            {compression.words}
          </Text>
        </div>
      )}
      {canCompressToSend && (
        <div className={css.Line}>
          <Chip type="button" variant="Primary" radii="Pill" onClick={onCompress}>
            <Text size="B300">Compress to send</Text>
          </Chip>
        </div>
      )}
      {isAnimating && (
        <Text size="T200" priority="300">
          Preparing animated thumbnail...
        </Text>
      )}
      {tooLarge && (
        <div className={`${css.Line} ${css.TooLarge}`}>
          <Icon src={Icons.Warning} size="50" />
          <Text size="T200">
            This file is <b>{tooLarge.size}</b>. The upload limit is <b>{tooLarge.limit}</b>.
            {tooLarge.cannotCompress && ' This device can’t compress it.'}
          </Text>
        </div>
      )}
    </>
  );
}

export type CardActions = {
  onRemove: (id: string) => void;
  onMove: (id: string, index: number) => void;
  onCover: (id: string) => void;
  onTurnCompression: (id: string) => void;
  onCompress: (id: string) => void;
};

type FileCardProps = CardActions & {
  item: TUploadItem;
  index: number;
  /** How many files can be moved. */
  count: number;
  isNumbered: boolean;
  limit: number | undefined;
};

export function FileCard({
  item,
  index,
  count,
  isNumbered,
  limit,
  onRemove,
  onMove,
  onCover,
  onTurnCompression,
  onCompress,
}: FileCardProps) {
  const { id, file } = item;
  const cardRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLDivElement>(null);
  const canMove = count > 1;
  const { isDragged, edge } = useCardDrag({ cardRef, handleRef, id, index, canMove, onMove });

  return (
    <div
      ref={cardRef}
      className={css.Card}
      role="group"
      aria-label={getFileName(file)}
      data-dragging={isDragged || undefined}
      data-drop-edge={edge}
    >
      <CardHead
        file={file}
        position={isNumbered ? index + 1 : undefined}
        onRemove={() => onRemove(id)}
      >
        {canMove && (
          <MoveButtons
            index={index}
            count={count}
            onMove={(to) => onMove(id, to)}
            handleRef={handleRef}
          />
        )}
      </CardHead>
      {hasPicture(item) && <FilePicture item={item} onCover={() => onCover(id)} />}
      <CardLines
        lines={fileLines(item, limit, bytesToSize)}
        onTurnCompression={() => onTurnCompression(id)}
        onCompress={() => onCompress(id)}
      />
    </div>
  );
}
