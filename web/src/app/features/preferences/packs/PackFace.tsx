import React from 'react';
import { Icon, Icons, toRem } from 'folds';
import { PackMedia } from '../../../components/PackMedia';
import type { PackImage } from '../../../plugins/custom-emoji/types';
import * as css from './packs.css';
import { PicturesAsked } from '../../../state/hooks/picturesHeld';

/** A picture of a pack, or the place of one. */
export function PackFace({
  image,
  name,
  size = 44,
}: {
  image?: Pick<PackImage, 'url' | 'info'>;
  /** Said to a screen reader; without one the words beside it say what it is. */
  name?: string;
  size?: number;
}) {
  const square = { width: toRem(size), height: toRem(size) };
  if (!image) {
    return (
      <span className={css.Empty} style={square}>
        <Icon src={Icons.Smile} size="200" />
      </span>
    );
  }
  return (
    <span className={css.Face} style={square} title={name && `:${name}:`}>
      <PicturesAsked>
        <PackMedia
          mxc={image.url}
          info={image.info}
          size={size}
          alt={name ?? ''}
          style={{ ...square, objectFit: 'contain' }}
          interactive={false}
        />
      </PicturesAsked>
    </span>
  );
}
