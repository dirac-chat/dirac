import { Chip, Text } from 'folds';
import React from 'react';
import { useRoomCreatorsTag } from '../../hooks/useRoomCreatorsTag';
import { PowerColorBadge, PowerIcon } from '../power';
import { powerTagIconSrc } from '../../hooks/usePowerTags';
import { useMediaUrl } from '../../hooks/useMediaClient';

// The menu this chip opened led to the room's permission settings; it comes
// back with them.
export function CreatorChip() {
  const mediaUrl = useMediaUrl();
  const tag = useRoomCreatorsTag();
  const tagIconSrc = tag.icon && powerTagIconSrc(mediaUrl, tag.icon);

  return (
    <Chip
      as="span"
      variant="Success"
      outlined
      radii="Pill"
      before={<PowerColorBadge color={tag.color} />}
      after={tagIconSrc ? <PowerIcon size="50" iconSrc={tagIconSrc} /> : undefined}
    >
      <Text size="B300" truncate>
        {tag.name}
      </Text>
    </Chip>
  );
}
