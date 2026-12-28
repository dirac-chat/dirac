import React from 'react';
import { Box, Chip, Text, color, config, toRem } from 'folds';
import type { ReactionCount } from '../../../backend/protocol.gen';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { usePictureHeld } from '../../state/hooks/picturesHeld';

const PICTURE = toRem(16);
// Nothing happens when one is pressed, and none looks as if it did.
const PILL = { cursor: 'default', backgroundColor: color.Surface.Container };

function Reaction({ reaction: { key, shortcode, count } }: { reaction: ReactionCount }) {
  const mediaUrl = useMediaUrl();
  const held = usePictureHeld(key);
  const custom = key.startsWith('mxc://');
  const picture = custom && !held ? mediaUrl(key) : undefined;
  return (
    <Chip as="span" variant="Surface" radii="Pill" style={PILL}>
      {picture && (
        <img
          src={picture}
          alt={shortcode || key}
          style={{ width: PICTURE, height: PICTURE, objectFit: 'contain' }}
        />
      )}
      <Text as="span" size="T200">
        {custom ? `:${shortcode || 'custom'}:` : key}
      </Text>
      <Text as="span" size="T200">
        {count}
      </Text>
    </Chip>
  );
}

/** How often a message was reacted to, as the index counted. */
export function ResultReactions({ reactions }: { reactions: ReactionCount[] }) {
  return (
    <Box wrap="Wrap" gap="100" style={{ marginTop: config.space.S100 }}>
      {reactions.map((reaction) => (
        <Reaction key={reaction.key} reaction={reaction} />
      ))}
    </Box>
  );
}
