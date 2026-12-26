import { PictureStart, firstFrameOf, startOf } from '../../utils/media/movingPicture';
import { withoutPlace } from '../../utils/media/withoutPlace';
import { Cut, Frame, Size, isAll, outputSize, rectOf } from './cut';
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
    // A drawing may come without a size, and then has no part to cut out.
    if (!image.naturalWidth || !image.naturalHeight) throw new Error(UNREADABLE);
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
const drawCut = async (
  frame: Frame,
  { image, size }: OpenPicture,
  cut: Cut,
  from: File
): Promise<File> => {
  const part = rectOf(frame, size, cut);
  const canvas = Object.assign(document.createElement('canvas'), outputSize(frame, part));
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

/** The file to use of a picture and its cut, moving when the picture does. */
export const cutPicture = async (
  frame: Frame,
  picture: OpenPicture,
  cut: Cut,
  file: File,
  signal: AbortSignal,
  progress: (part: number) => void
): Promise<File> => {
  const { size, moving } = picture;
  // Of one that has the shape already and is taken whole nothing is made anew.
  if (frame.name === 'picture' && isAll(frame, size, cut)) return file;
  if (!moving) return drawCut(frame, picture, cut, file);
  if (frame.name === 'banner' && goesAsItIs(size, cut, file.size, moving))
    return withoutPlace(file);
  return cutMoving(frame, file, rectOf(frame, size, cut), moving.frames, signal, progress);
};
