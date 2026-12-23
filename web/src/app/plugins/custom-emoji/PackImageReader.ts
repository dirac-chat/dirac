import { objectOf, packImageInfo } from './packContent';
import { ImageUsage, PackImage } from './types';

export class PackImageReader {
  public readonly shortcode: string;

  public readonly url: string;

  public readonly info: PackImage['info'];

  private readonly image: Omit<PackImage, 'url'>;

  constructor(shortcode: string, url: string, image: Omit<PackImage, 'url'>) {
    this.shortcode = shortcode;
    this.url = url;

    this.image = image;
    this.info = packImageInfo(image.info);
  }

  /** Reads an entry of a pack; `undefined` for one that is no image. */
  static fromPackImage(shortcode: string, entry: unknown): PackImageReader | undefined {
    const image = objectOf(entry);
    const url = image?.url;

    if (!image || typeof url !== 'string') return undefined;

    return new PackImageReader(shortcode, url, image);
  }

  get body(): string | undefined {
    const { body } = this.image;
    return typeof body === 'string' ? body : undefined;
  }

  get usage(): ImageUsage[] | undefined {
    const usg = this.image.usage;
    if (!Array.isArray(usg)) return undefined;

    const knownUsage = usg.filter((u) => u === ImageUsage.Emoticon || u === ImageUsage.Sticker);

    return knownUsage.length > 0 ? knownUsage : undefined;
  }

  get content(): PackImage {
    return {
      ...this.image,
      url: this.url,
    };
  }
}
