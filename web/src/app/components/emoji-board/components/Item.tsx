import React from 'react';
import { Box } from 'folds';
import { EmojiItemInfo, EmojiType } from '../types';
import * as css from './styles.css';
import { PackImageReader } from '../../../plugins/custom-emoji';
import { IEmoji } from '../../../plugins/emoji';
import { useCachedMediaSrc } from '../../../hooks/useCachedMediaSrc';

export const getEmojiItemInfo = (element: Element): EmojiItemInfo | undefined => {
  const label = element.getAttribute('title');
  const type = element.getAttribute('data-emoji-type') as EmojiType | undefined;
  const data = element.getAttribute('data-emoji-data');
  const shortcode = element.getAttribute('data-emoji-shortcode');

  if (type && data && shortcode && label)
    return {
      type,
      data,
      shortcode,
      label,
    };
  return undefined;
};

type EmojiItemProps = {
  emoji: IEmoji;
};
export function EmojiItem({ emoji }: EmojiItemProps) {
  return (
    <Box
      as="button"
      type="button"
      alignItems="Center"
      justifyContent="Center"
      className={css.EmojiItem}
      title={emoji.label}
      aria-label={`${emoji.label} emoji`}
      data-emoji-type={EmojiType.Emoji}
      data-emoji-data={emoji.unicode}
      data-emoji-shortcode={emoji.shortcode}
    >
      {emoji.unicode}
    </Box>
  );
}

type CustomEmojiItemProps = {
  image: PackImageReader;
};
export function CustomEmojiItem({ image }: CustomEmojiItemProps) {
  const { src, ref } = useCachedMediaSrc(image.url);
  return (
    <Box
      as="button"
      type="button"
      alignItems="Center"
      justifyContent="Center"
      className={css.EmojiItem}
      title={image.body || image.shortcode}
      aria-label={`${image.body || image.shortcode} emoji`}
      data-emoji-type={EmojiType.CustomEmoji}
      data-emoji-data={image.url}
      data-emoji-shortcode={image.shortcode}
    >
      {/* The wrapper is what the viewport observer watches; the <img> only
          mounts once a source exists, because an <img> without src shows the
          browser's broken-image glyph. */}
      <span ref={ref} className={`${css.MediaSlot} ${css.CustomEmojiImg}`} aria-hidden={!src}>
        {src && (
          <img
            loading="lazy"
            decoding="async"
            className={css.CustomEmojiImg}
            alt={image.body || image.shortcode}
            src={src}
          />
        )}
      </span>
    </Box>
  );
}

type StickerItemProps = {
  image: PackImageReader;
};

export function StickerItem({ image }: StickerItemProps) {
  const { src, ref } = useCachedMediaSrc(image.url);
  return (
    <Box
      as="button"
      type="button"
      alignItems="Center"
      justifyContent="Center"
      className={css.StickerItem}
      title={image.body || image.shortcode}
      aria-label={`${image.body || image.shortcode} emoji`}
      data-emoji-type={EmojiType.Sticker}
      data-emoji-data={image.url}
      data-emoji-shortcode={image.shortcode}
    >
      {/* The wrapper is what the viewport observer watches; the <img> only
          mounts once a source exists, because an <img> without src shows the
          browser's broken-image glyph. */}
      <span ref={ref} className={`${css.MediaSlot} ${css.StickerImg}`} aria-hidden={!src}>
        {src && (
          <img
            loading="lazy"
            decoding="async"
            className={css.StickerImg}
            alt={image.body || image.shortcode}
            src={src}
          />
        )}
      </span>
    </Box>
  );
}
