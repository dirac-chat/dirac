import React, { useSyncExternalStore } from 'react';
import { IconButton, Text } from 'folds';
import { useRecentEmoji } from '../../../hooks/useRecentEmoji';
import { PackMedia } from '../../../components/PackMedia';
import * as css from './styles.css';

/** A flag that components can follow without their parent re-rendering. */
export type Flag = {
  get: () => boolean;
  set: (value: boolean) => void;
  subscribe: (listener: () => void) => () => void;
};

export const createFlag = (): Flag => {
  let value = false;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => {
      if (next === value) return;
      value = next;
      listeners.forEach((listener) => listener());
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
};

/**
 * The emoji the user reacts with most, in a message's toolbar. They hold
 * still while the pointer is on the message or `held`, so that reacting
 * with one does not move another under the pointer.
 */
export function ToolbarReactions({
  roomId,
  pointerOn,
  held,
  onReaction,
}: {
  roomId?: string;
  pointerOn: Flag;
  held: boolean;
  onReaction: (keyOrMxc: string, shortcode: string) => void;
}) {
  const hovered = useSyncExternalStore(pointerOn.subscribe, pointerOn.get);
  const recentEmojis = useRecentEmoji(3, 'reaction', hovered || held);
  return (
    <>
      {recentEmojis.map((emoji) => {
        const isCustom = 'url' in emoji;
        const key = isCustom ? emoji.url : emoji.unicode;
        return (
          <IconButton
            key={key}
            className={css.MessageInlineReaction}
            variant="SurfaceVariant"
            size="300"
            radii="300"
            title={emoji.shortcode}
            aria-label={`React with ${emoji.shortcode}`}
            onClick={() => onReaction(key, emoji.shortcode)}
          >
            {isCustom ? (
              <PackMedia
                interactive={false}
                roomId={roomId}
                mxc={key}
                size={32}
                alt={emoji.shortcode}
                loading="lazy"
                style={{ width: '1em', height: '1em', objectFit: 'contain' }}
              />
            ) : (
              <Text size="T300">{emoji.unicode}</Text>
            )}
          </IconButton>
        );
      })}
    </>
  );
}
