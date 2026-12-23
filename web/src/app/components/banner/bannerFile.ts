import { inspectPackMedia } from '../../utils/media/inspectPackMedia';
import { PreparedPackMedia, preparePackMedia } from '../../utils/media/preparePackMedia';
import { BANNER_MAX } from '../../utils/media/avatarSource';
import { Cut, Size, outputSize, rectOf } from './cut';

const UNREADABLE = 'Dirac cannot read this picture. Choose another one.';

export type OpenPicture = {
  image: HTMLImageElement;
  size: Size;
  /** Whether it moves, which a cut would stop. */
  moving: boolean;
  /** Lets go of its memory. */
  close: () => void;
};

/** Reads the picture in a file that the user chose. */
export const openPicture = async (file: File): Promise<OpenPicture> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const moving = inspectPackMedia(bytes, file.type).animated === true;
  const src = URL.createObjectURL(file);
  const image = new Image();
  image.src = src;
  try {
    await image.decode();
  } catch {
    URL.revokeObjectURL(src);
    throw new Error(UNREADABLE);
  }
  return {
    image,
    size: { width: image.naturalWidth, height: image.naturalHeight },
    moving,
    close: () => URL.revokeObjectURL(src),
  };
};

/** The part of a picture that was cut out, as a file with nothing else of the first in it. */
export const drawCut = async (
  { image, size }: OpenPicture,
  cut: Cut,
  from: File
): Promise<File> => {
  const part = rectOf(size, cut);
  const canvas = Object.assign(document.createElement('canvas'), outputSize(part));
  const { width, height } = canvas;
  const context = canvas.getContext('2d');
  if (!context) throw new Error(UNREADABLE);
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, part.left, part.top, part.width, part.height, 0, 0, width, height);
  // What a camera makes has nothing to see through.
  const type = /jpe?g|hei[cf]/.test(from.type) ? 'image/jpeg' : 'image/png';
  const blob = await new Promise<Blob | null>((done) => {
    canvas.toBlob(done, type, 0.92);
  });
  if (!blob) throw new Error(UNREADABLE);
  const name = from.name.replace(/\.[^.]+$/, '');
  return new File([blob], `${name}.${type === 'image/jpeg' ? 'jpg' : 'png'}`, { type });
};

/** Makes the file smaller where nothing is lost by it, and leaves a moving picture moving. */
export const prepareBanner = (file: File, signal: AbortSignal): Promise<PreparedPackMedia> =>
  preparePackMedia(file, {
    optimize: true,
    signal,
    targets: { original: BANNER_MAX, preview: BANNER_MAX },
    generatePreview: false,
  });
