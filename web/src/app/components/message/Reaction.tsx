import React, { useCallback } from 'react';
import { Box, Text, as } from 'folds';
import classNames from 'classnames';
import { PackMedia } from '../PackMedia';
import * as css from './Reaction.css';
import { getHexcodeForEmoji, getShortcodeFor } from '../../plugins/emoji';
import { useLongPress } from '../../hooks/useLongPress';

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
  return (
    <Box
      as="button"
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
            {reaction}
          </Text>
        )}
      </Text>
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
          <b>{names.length - 3} others</b>
        </>
      )}
      <Text as="span" size="Inherit" priority="300">
        {' reacted with '}
      </Text>
      :<b>{shortcode}</b>:
    </>
  );
}
