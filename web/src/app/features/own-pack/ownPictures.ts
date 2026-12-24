import { objectOf } from '../../plugins/custom-emoji/packContent';
import type { PackContent, PackImage, PackImages } from '../../plugins/custom-emoji/types';
import { packFits } from '../../utils/media/mergePackChanges';
import { Kind, Picture, draftOf } from '../preferences/packs/draft';

/** An emoji or sticker as it was used: where it is, and what it is called there. */
export type Seen = {
  mxc: string;
  shortcode: string;
  /** What it shows, in words, where that is known apart from its name. */
  body?: string;
  kind: Exclude<Kind, 'both'>;
  /** Of a sticker: who sent it, and whether as a spoiler. It can be hidden for either. */
  senderId?: string;
  markedAsSpoiler?: boolean;
};

/** Where a picture of the own pack was copied from. */
export const COPIED_FROM = 'chat.dirac.copied_from';

/** The user's own picture that is certainly this one: at its address, or copied from there. */
export const ownOf = (pack: PackContent, mxc: string): Picture | undefined =>
  draftOf(pack).pictures.find(
    ({ image }) => image.url === mxc || objectOf(image)?.[COPIED_FROM] === mxc
  );

/** The pack with one more picture in it, and everything else of it as it was. */
export const withImage = (pack: PackContent, name: string, image: PackImage): PackContent => {
  const images = { ...objectOf(pack.images), [name]: image } as PackImages;
  const next = { ...pack, images };
  if (packFits(next)) return next;
  throw new Error(
    'Your pack is full. In Settings → Emojis & Stickers, remove some items and save.'
  );
};
