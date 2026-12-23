import { PreparedPackMedia, preparePackMedia } from '../../utils/media/preparePackMedia';
import { BANNER_MAX } from '../../utils/media/avatarSource';
import { PictureStart, firstFrameOf, startOf } from '../../utils/media/movingPicture';
import { withoutPlace } from '../../utils/media/withoutPlace';
import { Cut, Size, outputSize, rectOf } from './cut';
import { cutMoving, goesAsItIs } from './cutMoving';

const UNREADABLE = 'Dirac cannot read this picture. Choose another one.';

export type OpenPicture = {
  image: HTMLImageElement;
  size: Size;
  /** What is known of its frames, when it moves. */
  moving?: PictureStart;
  /** Lets go of its memory. */
  close: () => void;
};

/** Reads the picture in a file that the user chose; `still` shows only its first frame. */
export const openPicture = async (file: File, still: boolean): Promise<OpenPicture> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const start = startOf(bytes, true);
  const moving = start.moves ? start : undefined;
  const src = URL.createObjectURL((moving && still && firstFrameOf(bytes)) || file);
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
const drawCut = async ({ image, size }: OpenPicture, cut: Cut, from: File): Promise<File> => {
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

/** The file to upload of a picture and its cut, moving when the picture does. */
export const cutPicture = async (
  picture: OpenPicture,
  cut: Cut,
  file: File,
  signal: AbortSignal,
  progress: (part: number) => void
): Promise<File> => {
  const { size, moving } = picture;
  if (!moving) return drawCut(picture, cut, file);
  if (goesAsItIs(size, cut, file.size, moving)) return withoutPlace(file);
  return cutMoving(file, rectOf(size, cut), moving.frames, signal, progress);
};

/** Makes the file smaller where nothing is lost by it. One that moves is as small as it should be. */
export const prepareBanner = async (
  file: File,
  moving: boolean,
  signal: AbortSignal
): Promise<Pick<PreparedPackMedia, 'file' | 'info'>> =>
  moving
    ? { file, info: { mimetype: file.type } }
    : preparePackMedia(file, {
        optimize: true,
        signal,
        targets: { original: BANNER_MAX, preview: BANNER_MAX },
        generatePreview: false,
      });
