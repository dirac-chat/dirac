import React, { useCallback, useMemo, useRef } from 'react';
import { Text } from 'folds';
import { mergePackChanges, assertPackEventSize } from '../../utils/media/mergePackChanges';
import { IPowerLevels } from '../../hooks/usePowerLevels';
import { usePackClient } from '../../hooks/usePackClient';
import { useRoomPack } from '../../hooks/usePacks';
import { useAccount, useStreamValue } from '../../../backend/hooks';
import { ImagePackContent } from './ImagePackContent';
import { ImagePack, PackContent } from '../../plugins/custom-emoji';
import { StateEvent } from '../../../types/matrix/room';
import { randomStr } from '../../utils/common';
import { getRoomPermissionsAPI } from '../../hooks/useRoomPermissions';
import { privilegedCreators } from '../../hooks/useRoomDetails';
import { deleteRoomPack } from '../../plugins/custom-emoji/managePack';

type RoomImagePackProps = {
  roomId: string;
  roomName: string;
  stateKey: string;
  onDeleted?: () => void;
};

const NO_POWER_LEVELS: IPowerLevels = {};

export function RoomImagePack({ roomId, roomName, stateKey, onDeleted }: RoomImagePackProps) {
  const mx = usePackClient();
  const userId = useAccount();
  // The room's settings may not be what opened this pack: the pack of a
  // room is also reached from the user's own settings.
  const details = useStreamValue('room', { roomId }, userId);
  const permissions = useMemo(
    () =>
      getRoomPermissionsAPI(
        privilegedCreators(details),
        (details?.powerLevels as IPowerLevels | undefined) ?? NO_POWER_LEVELS
      ),
    [details]
  );
  const canEditImagePack = permissions.stateEvent(StateEvent.PoniesRoomEmotes, userId);
  const permissionRef = useRef(canEditImagePack);
  permissionRef.current = canEditImagePack;

  const fallbackPack = useMemo(() => {
    const fakePackId = randomStr(4);
    return new ImagePack(
      fakePackId,
      {},
      {
        roomId,
        stateKey,
      }
    );
  }, [roomId, stateKey]);
  const imagePack = useRoomPack(roomId, stateKey) ?? fallbackPack;

  const handleUpdate = useCallback(
    async (packContent: PackContent, base: PackContent) => {
      const { address } = imagePack;
      if (!address) return;

      if (!permissions.stateEvent(StateEvent.PoniesRoomEmotes, userId))
        throw new Error('You no longer have permission to edit this pack.');
      let current: PackContent = {};
      try {
        current = await mx.getStateEvent(
          address.roomId,
          StateEvent.PoniesRoomEmotes,
          address.stateKey
        );
      } catch (error) {
        if ((error as { errcode?: string }).errcode !== 'M_NOT_FOUND') throw error;
      }
      const merged = mergePackChanges(base, packContent, current);
      assertPackEventSize(merged);
      await mx.sendStateEvent(address.roomId, StateEvent.PoniesRoomEmotes, merged, address.stateKey);
    },
    [mx, imagePack, permissions, userId]
  );

  if (imagePack.deleted)
    return (
      <Text role="status">
        This pack was deleted or is unavailable. Return to Emojis &amp; Stickers to select another
        pack.
      </Text>
    );

  return (
    <ImagePackContent
      imagePack={imagePack}
      canEdit={canEditImagePack}
      onUpdate={handleUpdate}
      sourceName={roomName}
      onDelete={async (reviewed) => {
        await deleteRoomPack(mx, { roomId, stateKey }, reviewed, () => permissionRef.current);
        onDeleted?.();
      }}
    />
  );
}
