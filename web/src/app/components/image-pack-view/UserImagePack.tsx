import React, { useCallback, useMemo } from 'react';
import { mergePackChanges } from '../../utils/media/mergePackChanges';
import { ImagePackContent } from './ImagePackContent';
import { ImagePack, PackContent } from '../../plugins/custom-emoji';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { AccountDataEvent } from '../../../types/matrix/accountData';
import { useUserImagePack } from '../../hooks/useImagePacks';

export function UserImagePack() {
  const mx = useMatrixClient();

  const defaultPack = useMemo(() => new ImagePack(mx.getUserId() ?? '', {}, undefined), [mx]);
  const imagePack = useUserImagePack();

  const handleUpdate = useCallback(
    async (packContent: PackContent, base: PackContent) => {
      const current = (await mx.getAccountDataFromServer(
        AccountDataEvent.PoniesUserEmotes as any
      )) as unknown as PackContent | undefined;
      const merged = mergePackChanges(base, packContent, current ?? {});
      await mx.setAccountData(AccountDataEvent.PoniesUserEmotes as any, merged as any);
    },
    [mx]
  );

  return <ImagePackContent imagePack={imagePack ?? defaultPack} canEdit onUpdate={handleUpdate} />;
}
