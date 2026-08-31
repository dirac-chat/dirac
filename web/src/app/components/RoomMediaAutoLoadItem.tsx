import React from 'react';
import { Icon, Icons, MenuItem, Text } from 'folds';
import { hiddenRoomMediaKey } from '../state/hiddenMedia';
import { useIsMediaHidden, useSetMediaHidden } from '../state/hooks/hiddenMedia';

const DISABLE_TITLE =
  'Stop fetching media in this room: images, videos and preview media show a ' +
  '"View" button and only load when you click them (link preview text still ' +
  'loads). Saves bandwidth and keeps unwanted media from ever loading. Synced ' +
  'across your devices unless list sync is turned off in Settings → Account → ' +
  'Hidden Media Users.';
const ENABLE_TITLE = 'Resume auto-loading media in this room.';

type RoomMediaAutoLoadItemProps = {
  roomId: string;
  onClose?: () => void;
};

// Per-room media auto-load kill switch — the room-level counterpart of the
// per-user media filter, but harder: media is never fetched instead of being
// blurred after the fact. Room-scoped because whole rooms (not just single
// senders) can be consistently NSFW/heavy.
export function RoomMediaAutoLoadItem({ roomId, onClose }: RoomMediaAutoLoadItemProps) {
  const key = hiddenRoomMediaKey(roomId);
  const disabled = useIsMediaHidden(key);
  const setMediaHidden = useSetMediaHidden();

  const handleToggle = () => {
    setMediaHidden({ type: disabled ? 'SHOW' : 'HIDE', key });
    onClose?.();
  };

  return (
    <MenuItem
      size="300"
      after={<Icon size="100" src={disabled ? Icons.Photo : Icons.EyeBlind} />}
      radii="300"
      onClick={handleToggle}
      title={disabled ? ENABLE_TITLE : DISABLE_TITLE}
    >
      <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
        {disabled ? 'Enable Media Auto Load' : 'Disable Media Auto Load'}
      </Text>
    </MenuItem>
  );
}
