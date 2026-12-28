import { registerPackMedia } from '../../utils/media/packMediaRegistry';
import type { PackAddress } from './PackAddress';
import { PackImageReader } from './PackImageReader';
import { objectOf } from './packContent';
import { EVERY_USAGE, textOf, usagesOf } from './packFields';
import { ImageUsage, PackContent } from './types';

/** A pack of emoji and stickers. */
export class ImagePack {
  /** The account for the user's own pack, else its room and state key. */
  readonly id: string;

  /** As it was received. */
  readonly content: PackContent;

  readonly address: PackAddress | undefined;

  /** Matrix deletes no state: a deleted pack is one with nothing in it. */
  readonly deleted: boolean;

  readonly meta: { readonly name: string | undefined; readonly avatar: string | undefined };

  // Made once: lists on screen are drawn from them.
  private readonly imagesFor: Record<ImageUsage, PackImageReader[]> = {
    [ImageUsage.Emoticon]: [],
    [ImageUsage.Sticker]: [],
  };

  constructor(id: string, content: PackContent, address: PackAddress | undefined) {
    this.id = id;
    this.content = content;
    this.address = address;

    const { pack, images } = objectOf(content) ?? {};
    this.deleted = pack === undefined && images === undefined;
    const said = objectOf(pack);
    this.meta = { name: textOf(said?.display_name), avatar: textOf(said?.avatar_url) };

    const usual = usagesOf(said?.usage) ?? EVERY_USAGE;
    Object.entries(objectOf(images) ?? {}).forEach(([shortcode, entry]) => {
      const image = PackImageReader.fromPackImage(shortcode, entry);
      if (!image) return;
      new Set(image.usage ?? usual).forEach((usage) => this.imagesFor[usage].push(image));
      // How its picture is loaded must be known before it is drawn.
      registerPackMedia(image.url, image.info);
    });
    // Last, as it says nothing of a picture that is one of the images too.
    if (this.meta.avatar !== undefined) registerPackMedia(this.meta.avatar);
  }

  /** The images for `usage` in the order of the pack, each time the same list. */
  getImages(usage: ImageUsage): PackImageReader[] {
    return this.imagesFor[usage];
  }
}
