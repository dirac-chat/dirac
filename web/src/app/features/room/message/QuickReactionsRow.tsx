import React from 'react';
import classNames from 'classnames';
import { Box, IconButton, Line, Text } from 'folds';
import { PackMedia } from '../../../components/PackMedia';
import { useQuickReactions } from '../../../hooks/useRecentEmoji';
import * as css from './QuickReactionsRow.css';
import { MessageQuickReaction } from './styles.css';

/** As large as a letter, whatever shape the picture has. */
const AS_A_LETTER = { width: '1em', height: '1em', objectFit: 'contain' } as const;

type QuickReactionsRowProps = { onPick: (key: string, shortcode: string) => void };

/** The reactions the user gives most, at the top of a message's menu. */
export function QuickReactionsRow({ onPick }: QuickReactionsRowProps) {
  const reactions = useQuickReactions(true);
  if (reactions.length === 0) return null;

  return (
    <>
      <Box className={css.Row} justifyContent="Center" gap="200">
        {reactions.map((emoji) => {
          const isCustom = 'url' in emoji;
          const key = isCustom ? emoji.url : emoji.unicode;
          const { shortcode } = emoji;
          return (
            <IconButton
              key={key}
              className={classNames(MessageQuickReaction, css.Reaction)}
              variant="SurfaceVariant"
              radii="Pill"
              title={shortcode}
              aria-label={`React with ${shortcode}`}
              onClick={() => onPick(key, shortcode)}
            >
              <Text as="span" size="T500">
                {isCustom ? (
                  <PackMedia
                    mxc={key}
                    size={32}
                    alt={shortcode}
                    interactive={false}
                    loading="lazy"
                    style={AS_A_LETTER}
                  />
                ) : (
                  key
                )}
              </Text>
            </IconButton>
          );
        })}
      </Box>
      <Line size="300" />
    </>
  );
}
