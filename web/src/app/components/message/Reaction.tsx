import React, { MouseEvent } from 'react';
import classNames from 'classnames';
import { Text, as } from 'folds';
import { useLongPress } from '../../hooks/useLongPress';
import { nameInWords } from '../../utils/nameInWords';
import { Faint, NamesInSentence } from '../NamesInSentence';
import { PackMedia } from '../PackMedia';
import { reactionName } from './reactionName';
import { NO_TEXT, reactionKind } from './reactionText';
import * as css from './Reaction.css';
import { usePictureHeld } from '../../state/hooks/picturesHeld';

/** Both are told of an event, the first one first. */
const both =
  <E,>(first: (event: E) => void, second?: (event: E) => void) =>
  (event: E) => {
    first(event);
    second?.(event);
  };

const noInspecting = () => undefined;

type ReactionProps = {
  count: number;
  /** What was sent: an emoji, the `mxc://` address of a picture, or any words. */
  reaction: string;
  shortcode?: string;
  /** A finger rested on it. */
  onInspect?: () => void;
};

/** A reaction and how many gave it. */
export const Reaction = as<'button', ReactionProps>(
  (
    {
      as: Element = 'button',
      className,
      count,
      reaction,
      shortcode,
      onInspect,
      onTouchStart,
      onContextMenuCapture,
      onClickCapture,
      onPointerDownCapture,
      onKeyDownCapture,
      ...props
    },
    ref
  ) => {
    const hold = useLongPress(onInspect ?? noInspecting, {
      ignoreInteractive: false,
      identity: reaction,
      disabled: !onInspect,
    });
    const held = usePictureHeld(reaction);
    const kind = held ? 'words' : reactionKind(reaction);
    let words = kind === 'nothing' ? NO_TEXT : reaction;
    if (held) words = `:${shortcode?.replace(/^:+|:+$/g, '') || 'emoji'}:`;

    let label: string | undefined;
    if (kind === 'words') label = `“${nameInWords(words)}”, ${count}`;
    if (kind === 'nothing') label = `${NO_TEXT}, ${count}`;

    return (
      <Element
        type="button"
        aria-label={label}
        className={classNames(css.Chip, className)}
        onTouchStart={both(hold.onTouchStart, onTouchStart)}
        onContextMenuCapture={both(hold.onContextMenuCapture, onContextMenuCapture)}
        onClickCapture={(evt: MouseEvent<HTMLButtonElement>) => {
          hold.onClickCapture(evt);
          // The click that ends a held press is none.
          if (!evt.isPropagationStopped()) onClickCapture?.(evt);
        }}
        onPointerDownCapture={both(hold.onPointerDownCapture, onPointerDownCapture)}
        onKeyDownCapture={both(hold.onKeyDownCapture, onKeyDownCapture)}
        {...props}
        ref={ref}
      >
        {reaction.startsWith('mxc://') && !held ? (
          <Text as="span" size="T400" className={css.Picture}>
            <PackMedia mxc={reaction} size={32} interactive={false} alt={shortcode || 'emoji'} />
          </Text>
        ) : (
          <Text
            as="span"
            size="T400"
            truncate
            className={classNames(css.What, kind === 'nothing' && css.Nothing)}
          >
            {words}
          </Text>
        )}
        {kind !== 'emoji' && <span className={css.Between} />}
        <Text as="span" size="T300">
          {count}
        </Text>
      </Element>
    );
  }
);

/** The sentence that says who gave a reaction. */
export function ReactionTooltipMsg({
  reaction,
  shortcode,
  names,
}: {
  reaction: string;
  shortcode?: string;
  names: string[];
}) {
  return (
    <>
      <NamesInSentence names={names} />
      {reactionKind(reaction) === 'nothing' ? (
        <Faint> reacted with no text</Faint>
      ) : (
        <>
          <Faint> reacted with </Faint>:<b>{reactionName(reaction, shortcode)}</b>:
        </>
      )}
    </>
  );
}
