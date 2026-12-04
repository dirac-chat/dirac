import { getDefaultStore } from 'jotai';
import { stageShareToRoom } from '../../src/app/features/share/stageShare';
import { settingsAtom } from '../../src/app/state/settings';

export const shareText = (account: string, roomId: string, text: string) =>
  stageShareToRoom(getDefaultStore(), account, roomId, { files: [], text });


export const setLosslessCompression = (mode: 'off' | 'ask' | 'auto') => {
  getDefaultStore().set(settingsAtom, (settings) => ({
    ...settings,
    imageCompression: {
      ...settings.imageCompression,
      enabled: mode !== 'off',
      categories: {
        ...settings.imageCompression.categories,
        lossless: { enabled: true, askAboveMib: 0, autoAboveMib: mode === 'auto' ? 0 : null },
      },
    },
  }));
};
