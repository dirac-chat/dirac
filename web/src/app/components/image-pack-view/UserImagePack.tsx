import React, { useCallback, useMemo, useRef } from 'react';
import { Text } from 'folds';
import { mergePackChanges } from '../../utils/media/mergePackChanges';
import { ImagePackContent } from './ImagePackContent';
import { ImagePack, PackContent } from '../../plugins/custom-emoji';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { AccountDataEvent } from '../../../types/matrix/accountData';
import { useUserImagePack } from '../../hooks/useImagePacks';
import { readCurrentAccountData, resetPersonalPack } from '../../plugins/custom-emoji/managePack';

export function UserImagePack({ onDeleted }: { onDeleted?: () => void }) {
  const mx = useMatrixClient();

  const defaultPack = useMemo(() => new ImagePack(mx.getUserId() ?? '', {}, undefined), [mx]);
  const imagePack = useUserImagePack();
  const wasLive = useRef(false);
  if (imagePack && !imagePack.deleted) wasLive.current = true;

  const handleUpdate = useCallback(
    async (packContent: PackContent, base: PackContent) => {
      const current = await readCurrentAccountData<PackContent>(
        mx,
        AccountDataEvent.PoniesUserEmotes
      );
      const merged = mergePackChanges(base, packContent, current ?? {});
      await mx.setAccountData(AccountDataEvent.PoniesUserEmotes as any, merged as any);
    },
    [mx]
  );

  if (wasLive.current && (!imagePack || imagePack.deleted))
    return (
      <Text role="status">
        Your personal pack was reset. Return to Emojis &amp; Stickers to start a new pack.
      </Text>
    );

  return (
    <ImagePackContent
      imagePack={imagePack ?? defaultPack}
      canEdit
      onUpdate={handleUpdate}
      onDelete={async (reviewed) => {
        await resetPersonalPack(mx, reviewed);
        onDeleted?.();
      }}
    />
  );
}
