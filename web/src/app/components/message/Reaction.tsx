import React, { useCallback } from 'react';
import { Box, Text, as } from 'folds';
import classNames from 'classnames';
import { PackMedia } from '../PackMedia';
import * as css from './Reaction.css';
import { getHexcodeForEmoji, getShortcodeFor } from '../../plugins/emoji';
import { useLongPress } from '../../hooks/useLongPress';
import { othersCount } from '../../utils/othersCount';
import { NO_TEXT, reactionKind } from './reactionText';

export const Reaction = as<
  'button',
  {
    count: number;
    reaction: string;
    shortcode?: string;
    roomId?: string;
    onInspect?: () => void;
  }
>(({ className, count, reaction, shortcode, roomId, onInspect, ...props }, ref) => {
  const hold = useLongPress(
    useCallback(() => onInspect?.(), [onInspect]),
    {
      ignoreInteractive: false,
      disabled: !onInspect,
      identity: reaction,
    }
  );
  const kind = reactionKind(reaction);
  return (
    <Box
      as="button"
      aria-label={
        kind === 'emoji' ? undefined : `${kind === 'words' ? `“${reaction}”` : NO_TEXT}, ${count}`
      }
      className={classNames(css.Reaction, className)}
      alignItems="Center"
      shrink="No"
      gap="200"
      {...props}
      {...hold}
      onPointerDownCapture={(event) => {
        hold.onPointerDownCapture(event);
        props.onPointerDownCapture?.(event);
      }}
      onTouchStart={onInspect ? hold.onTouchStart : props.onTouchStart}
      onClickCapture={(event) => {
        hold.onClickCapture(event);
        if (!event.isPropagationStopped()) props.onClickCapture?.(event);
      }}
      ref={ref}
    >
      <Text className={css.ReactionText} as="span" size="T400">
        {reaction.startsWith('mxc://') ? (
          <PackMedia
            interactive={false}
            className={css.ReactionImg}
            mxc={reaction}
            roomId={roomId}
            size={32}
            alt={shortcode ?? 'emoji'}
          />
        ) : (
          <Text as="span" size="Inherit" truncate>
            {kind === 'nothing' ? <i>{NO_TEXT}</i> : reaction}
          </Text>
        )}
      </Text>
      {/* Words can end in a number, and the count is one. */}
      {kind !== 'emoji' && <span className={css.ReactionLine} />}
      <Text as="span" size="T300">
        {count}
      </Text>
    </Box>
  );
});

type ReactionTooltipMsgProps = {
  reaction: string;
  /** The shortcode a custom emoji was sent with. */
  shortcode?: string;
  /** What the users who reacted are called. */
  names: string[];
};

export function ReactionTooltipMsg({ reaction, shortcode: sent, names }: ReactionTooltipMsgProps) {
  const nothing = reactionKind(reaction) === 'nothing';
  const shortcode = sent ?? getShortcodeFor(getHexcodeForEmoji(reaction)) ?? reaction;

  return (
    <>
      {names.length === 1 && <b>{names[0]}</b>}
      {names.length === 2 && (
        <>
          <b>{names[0]}</b>
          <Text as="span" size="Inherit" priority="300">
            {' and '}
          </Text>
          <b>{names[1]}</b>
        </>
      )}
      {names.length === 3 && (
        <>
          <b>{names[0]}</b>
          <Text as="span" size="Inherit" priority="300">
            {', '}
          </Text>
          <b>{names[1]}</b>
          <Text as="span" size="Inherit" priority="300">
            {' and '}
          </Text>
          <b>{names[2]}</b>
        </>
      )}
      {names.length > 3 && (
        <>
          <b>{names[0]}</b>
          <Text as="span" size="Inherit" priority="300">
            {', '}
          </Text>
          <b>{names[1]}</b>
          <Text as="span" size="Inherit" priority="300">
            {', '}
          </Text>
          <b>{names[2]}</b>
          <Text as="span" size="Inherit" priority="300">
            {' and '}
          </Text>
          <b>{othersCount(names.length - 3)}</b>
        </>
      )}
      <Text as="span" size="Inherit" priority="300">
        {' reacted with '}
      </Text>
      {nothing ? (
        NO_TEXT.toLowerCase()
      ) : (
        <>
          :<b>{shortcode}</b>:
        </>
      )}
    </>
  );
}
