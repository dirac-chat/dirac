import React, { CSSProperties, ReactNode, memo } from 'react';
import type { PackImageReader } from '../../../plugins/custom-emoji';
import type { IEmoji } from '../../../plugins/emoji';
import { PackMedia } from '../../PackMedia';
import { EmojiItemInfo, EmojiType } from '../types';
import * as css from './styles.css';

/** What the element of an item says it is; undefined for any other element. */
export const getEmojiItemInfo = (element: Element): EmojiItemInfo | undefined => {
  const type = element.getAttribute('data-emoji-type');
  const data = element.getAttribute('data-emoji-data');
  const shortcode = element.getAttribute('data-emoji-shortcode');
  const label = element.getAttribute('title');
  if (!type || !data || !shortcode || !label) return undefined;
  return { type: type as EmojiType, data, shortcode, label };
};

const PICTURES = { 24: css.SidebarPicture, 32: css.EmojiPicture, 96: css.StickerPicture };

type PackPictureProps = {
  mxc: string;
  info?: PackImageReader['info'];
  alt: string;
  size: keyof typeof PICTURES;
  /** It stands by itself, not in a button: one that failed can be loaded again by a click. */
  alone?: boolean;
};
/** A picture of a pack in the board, up to `size` px wide and high. */
export function PackPicture({ mxc, info, alt, size, alone = false }: PackPictureProps) {
  return (
    <PackMedia
      asked
      interactive={alone}
      mxc={mxc}
      info={info}
      size={size}
      alt={alt}
      className={PICTURES[size]}
    />
  );
}

type ItemProps = EmojiItemInfo & { className: string; style?: CSSProperties; children: ReactNode };
function Item({ type, data, shortcode, label, className, style, children }: ItemProps) {
  return (
    <button
      type="button"
      className={className}
      style={style}
      title={label}
      aria-label={`${label} emoji`}
      data-emoji-type={type}
      data-emoji-data={data}
      data-emoji-shortcode={shortcode}
    >
      {children}
    </button>
  );
}

type EmojiItemProps = { emoji: IEmoji; style?: CSSProperties };
export const EmojiItem = memo(({ emoji, style }: EmojiItemProps) => (
  <Item
    type={EmojiType.Emoji}
    data={emoji.unicode}
    shortcode={emoji.shortcode}
    label={emoji.label}
    className={css.EmojiItem}
    style={style}
  >
    {emoji.unicode}
  </Item>
));

type ImageItemProps = { image: PackImageReader; style?: CSSProperties };
const imageItem = (type: EmojiType, className: string, size: 32 | 96) =>
  memo(({ image, style }: ImageItemProps) => {
    const label = image.body || image.shortcode;
    return (
      <Item
        type={type}
        data={image.url}
        shortcode={image.shortcode}
        label={label}
        className={className}
        style={style}
      >
        <PackPicture mxc={image.url} info={image.info} alt={label} size={size} />
      </Item>
    );
  });
export const CustomEmojiItem = imageItem(EmojiType.CustomEmoji, css.EmojiItem, 32);
export const StickerItem = imageItem(EmojiType.Sticker, css.StickerItem, 96);
