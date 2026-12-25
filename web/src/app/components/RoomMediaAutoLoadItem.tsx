import React from 'react';
import { Icon, Icons, MenuItem, Text } from 'folds';
import { hiddenRoomMediaKey } from '../state/hiddenMedia';
import { useIsMediaHidden, useSetMediaHidden } from '../state/hooks/hiddenMedia';

const DISABLE_TITLE =
  'Pictures, videos and preview images in this room load only when you choose View. ' +
  'Link preview text still loads.';
const ENABLE_TITLE = 'Use your usual media loading settings in this room.';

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
        {disabled ? 'Use usual media settings' : 'Load media manually'}
      </Text>
    </MenuItem>
  );
}
