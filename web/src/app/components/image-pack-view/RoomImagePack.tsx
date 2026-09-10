import React, { useCallback, useMemo, useRef } from 'react';
import { Text } from 'folds';
import { Room } from 'matrix-js-sdk';
import { mergePackChanges, assertPackEventSize } from '../../utils/media/mergePackChanges';
import { usePowerLevels } from '../../hooks/usePowerLevels';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { ImagePackContent } from './ImagePackContent';
import { ImagePack, PackContent } from '../../plugins/custom-emoji';
import { StateEvent } from '../../../types/matrix/room';
import { useRoomImagePack } from '../../hooks/useImagePacks';
import { randomStr } from '../../utils/common';
import { useRoomPermissions } from '../../hooks/useRoomPermissions';
import { useRoomCreators } from '../../hooks/useRoomCreators';
import { deleteRoomPack } from '../../plugins/custom-emoji/managePack';

type RoomImagePackProps = {
  room: Room;
  stateKey: string;
  onDeleted?: () => void;
};

export function RoomImagePack({ room, stateKey, onDeleted }: RoomImagePackProps) {
  const mx = useMatrixClient();
  const userId = mx.getUserId()!;
  const powerLevels = usePowerLevels(room);
  const creators = useRoomCreators(room);

  const permissions = useRoomPermissions(creators, powerLevels);
  const canEditImagePack = permissions.stateEvent(StateEvent.PoniesRoomEmotes, userId);
  const permissionRef = useRef(canEditImagePack);
  permissionRef.current = canEditImagePack;

  const fallbackPack = useMemo(() => {
    const fakePackId = randomStr(4);
    return new ImagePack(
      fakePackId,
      {},
      {
        roomId: room.roomId,
        stateKey,
      }
    );
  }, [room.roomId, stateKey]);
  const imagePack = useRoomImagePack(room, stateKey) ?? fallbackPack;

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
      await mx.sendStateEvent(
        address.roomId,
        StateEvent.PoniesRoomEmotes as any,
        merged as any,
        address.stateKey
      );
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
      sourceName={room.name}
      onDelete={async (reviewed) => {
        await deleteRoomPack(
          mx,
          { roomId: room.roomId, stateKey },
          reviewed,
          () => permissionRef.current
        );
        onDeleted?.();
      }}
    />
  );
}
