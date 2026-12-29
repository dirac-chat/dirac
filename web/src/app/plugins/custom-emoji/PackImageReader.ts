import { objectOf, packImageInfo } from './packContent';
import { textOf, usagesOf } from './packFields';
import { ImageUsage, PackImage } from './types';

/** One image of a pack, without what is of another kind than expected. */
export class PackImageReader {
  readonly shortcode: string;

  readonly url: string;

  readonly body: string | undefined;

  /** What the image says that it is for, if it says anything known. */
  readonly usage: ImageUsage[] | undefined;

  readonly info: PackImage['info'];

  constructor(shortcode: string, url: string, image: Omit<PackImage, 'url'>) {
    this.shortcode = shortcode;
    this.url = url;
    this.body = textOf(image.body);
    this.usage = usagesOf(image.usage);
    this.info = packImageInfo(image.info);
  }

  /** The image under `shortcode`, or undefined where `entry` is none. */
  static fromPackImage(shortcode: string, entry: unknown): PackImageReader | undefined {
    const image = objectOf(entry);
    const url = textOf(image?.url);
    if (!image || url === undefined) return undefined;
    return new PackImageReader(shortcode, url, image);
  }
}
