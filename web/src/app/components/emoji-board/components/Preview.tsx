import React from 'react';
import { PrimitiveAtom, atom, useAtomValue } from 'jotai';
import { Text } from 'folds';
import { EmojiItemInfo, EmojiType } from '../types';
import { PackPicture } from './Item';
import * as css from './styles.css';

export type PreviewData = Pick<EmojiItemInfo, 'type' | 'data' | 'shortcode'>;

export const createPreviewDataAtom = (initial?: PreviewData) =>
  atom<PreviewData | undefined>(initial);

type PreviewProps = { previewAtom: PrimitiveAtom<PreviewData | undefined> };
/** The line at the bottom: the item pointed at, with its shortcode. */
export function Preview({ previewAtom }: PreviewProps) {
  const shown = useAtomValue(previewAtom);
  if (!shown) return null;
  const { type, data, shortcode } = shown;
  return (
    <div className={css.Preview}>
      <div className={css.PreviewEmoji}>
        {type === EmojiType.Emoji ? (
          data
        ) : (
          <PackPicture mxc={data} alt={shortcode} size={32} alone />
        )}
      </div>
      <Text size="H5" truncate>
        :{shortcode}:
      </Text>
    </div>
  );
}
