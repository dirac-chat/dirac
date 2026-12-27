import React, { MouseEvent, RefObject } from 'react';
import { Icon, IconButton, Icons } from 'folds';
import { EmojiBoardTab } from '../../../components/emoji-board';

/** The text keeps the focus, and so a phone its keyboard. The press itself still counts. */
const keepFocus = (evt: MouseEvent) => evt.preventDefault();

const LOOK = {
  type: 'button',
  variant: 'SurfaceVariant',
  size: '300',
  radii: '300',
} as const;

type BoxButtonsProps = {
  /** The box is too small for the stickers to have a button of their own. */
  isNarrow: boolean;
  /** Absent where there is no room for it, or no poll may be started. */
  onPoll: (() => void) | undefined;
  isEditing: boolean;
  isFormatting: boolean;
  onFormatting: () => void;
  /** The tab of the emoji board that is open. */
  tab: EmojiBoardTab | undefined;
  onBoard: (tab: EmojiBoardTab, isSame: boolean) => void;
  emojiRef: RefObject<HTMLButtonElement | null>;
  canSend: boolean;
  onSend: () => void;
};

/** What stands to the right of the text. */
export function BoxButtons({
  isNarrow,
  onPoll,
  isEditing,
  isFormatting,
  onFormatting,
  tab,
  onBoard,
  emojiRef,
  canSend,
  onSend,
}: BoxButtonsProps) {
  const isEmoji = isNarrow ? tab !== undefined : tab === EmojiBoardTab.Emoji;
  const isSticker = tab === EmojiBoardTab.Sticker;
  // As the board opens the keyboard goes; what has the focus while it is there keeps it.
  const holdFocus = tab === undefined ? undefined : keepFocus;
  return (
    <>
      {onPoll && (
        <IconButton
          {...LOOK}
          onMouseDown={keepFocus}
          onClick={onPoll}
          disabled={isEditing}
          aria-label="Poll"
        >
          <Icon src={Icons.OrderList} />
        </IconButton>
      )}
      <IconButton
        {...LOOK}
        onMouseDown={keepFocus}
        onClick={onFormatting}
        aria-label="Formatting"
        aria-expanded={isFormatting}
      >
        <Icon src={isFormatting ? Icons.AlphabetUnderline : Icons.Alphabet} />
      </IconButton>
      {!isNarrow && (
        <IconButton
          {...LOOK}
          onMouseDown={holdFocus}
          onClick={() => onBoard(EmojiBoardTab.Sticker, isSticker)}
          aria-label="Stickers"
          aria-pressed={isSticker}
        >
          <Icon src={Icons.Sticker} filled={isSticker} />
        </IconButton>
      )}
      <IconButton
        {...LOOK}
        ref={emojiRef}
        onMouseDown={holdFocus}
        onClick={() => onBoard(EmojiBoardTab.Emoji, isEmoji)}
        aria-label="Emoji"
        aria-pressed={isEmoji}
      >
        <Icon src={Icons.Smile} filled={isEmoji} />
      </IconButton>
      <IconButton
        {...LOOK}
        onMouseDown={keepFocus}
        // Switched off for good, it would let the phone's keyboard go.
        onClick={canSend ? onSend : undefined}
        aria-label="Send"
        aria-disabled={!canSend}
      >
        <Icon src={Icons.Send} />
      </IconButton>
    </>
  );
}
