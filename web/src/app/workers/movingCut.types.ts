/** One way to encode it: the size of the picture, and the encoder's quality. */
export type MovingCutTry = { width: number; height: number; quality: number };

export type MovingCutJob = {
  file: Blob;
  /** What is cut out, in the picture's own pixels. */
  cut: { left: number; top: number; width: number; height: number };
  /** The size the file should not go over. */
  most: number;
  /** Tried in this order until one is within `most`; the last one is taken as it comes. */
  tries: MovingCutTry[];
};

export type MovingCutAnswer =
  /** `part` of the frames are done, in the try numbered `of`. */
  | { t: 'progress'; part: number; of: number }
  | { t: 'done'; bytes: Uint8Array<ArrayBuffer>; width: number; height: number }
  | { t: 'failed'; reason: string };
