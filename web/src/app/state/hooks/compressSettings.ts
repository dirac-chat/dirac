import { useMemo } from 'react';
import { settings, useSetting } from '../preferences';
import { mibOf, sizeOf } from '../preferences/sizes';
import type { CompressKind } from '../preferences';
import type {
  CategoryThresholdSetting,
  CompressionCategory,
  ImageCompressionSettings,
} from '../../utils/media/compression/types';

const inMib = ({ on, askAbove, autoAbove }: CompressKind): CategoryThresholdSetting => ({
  enabled: on,
  askAboveMib: mibOf(askAbove),
  autoAboveMib: autoAbove === null ? null : mibOf(autoAbove),
});

/** Whether and how pictures are compressed before they are sent, in the shape that works with. */
export const useCompressSettings = (): ImageCompressionSettings => {
  const [enabled] = useSetting('compress');
  const [quality] = useSetting('compress.quality');
  const [resolutionRedFlag] = useSetting('compress.askHuge');
  const [lossy] = useSetting('compress.lossy');
  const [lossless] = useSetting('compress.lossless');
  const [transparent] = useSetting('compress.transparent');
  const [animated] = useSetting('compress.animated');
  return useMemo(
    () => ({
      enabled,
      quality,
      resolutionRedFlag,
      categories: {
        lossy: inMib(lossy),
        lossless: inMib(lossless),
        transparent: inMib(transparent),
        animated: inMib(animated),
      },
    }),
    [enabled, quality, resolutionRedFlag, lossy, lossless, transparent, animated]
  );
};

/** Changes something about one kind of picture. */
export const changeCompressKind = (
  kind: CompressionCategory,
  patch: Partial<CategoryThresholdSetting>
): void =>
  settings.set(`compress.${kind}`, (now) => {
    const next = { ...inMib(now), ...patch };
    return {
      on: next.enabled,
      askAbove: sizeOf(next.askAboveMib),
      autoAbove: next.autoAboveMib === null ? null : sizeOf(next.autoAboveMib),
    };
  });
