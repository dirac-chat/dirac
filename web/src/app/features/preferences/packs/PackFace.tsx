import React from 'react';
import { Icon, Icons, toRem } from 'folds';
import { PackMedia } from '../../../components/PackMedia';
import type { PackImage } from '../../../plugins/custom-emoji/types';
import * as css from './packs.css';

/** A picture of a pack, or the place of one. */
export function PackFace({
  image,
  name,
  size = 44,
  roomId,
}: {
  image?: Pick<PackImage, 'url' | 'info'>;
  /** Said to a screen reader; without one the words beside it say what it is. */
  name?: string;
  size?: number;
  roomId?: string;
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
      <PackMedia
        mxc={image.url}
        info={image.info}
        size={size}
        alt={name ?? ''}
        roomId={roomId}
        style={{ ...square, objectFit: 'contain' }}
        interactive={false}
        asked
      />
    </span>
  );
}
