import React from 'react';
import { PrimitiveAtom, useAtomValue } from 'jotai';
import { Text } from 'folds';
import { EmojiItemInfo, EmojiType } from '../types';
import { PackPicture } from './Item';
import * as css from './styles.css';

/** The item that is pointed at. */
export type PointedAtom = PrimitiveAtom<Omit<EmojiItemInfo, 'label'> | undefined>;

/** The line at the bottom: the item pointed at, with its shortcode. */
export function Preview({ pointedAtom }: { pointedAtom: PointedAtom }) {
  const pointed = useAtomValue(pointedAtom);
  if (!pointed) return null;
  const { type, data, shortcode } = pointed;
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
