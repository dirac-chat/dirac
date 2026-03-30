const LOOP_APPLICATION_IDS = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0']);

type GifApplicationFrame = {
  application?: {
    id?: string;
    blocks?: Uint8Array;
  };
};

export const extractGifLoopCount = (
  frames: GifApplicationFrame[]
): number | undefined => {
  for (const frame of frames) {
    const application = frame.application;
    if (!application) continue;
    if (!application.id || !LOOP_APPLICATION_IDS.has(application.id)) {
      continue;
    }
    const blocks = application.blocks;
    if (!blocks || blocks.length < 3) continue;
    if (blocks[0] !== 1) continue;

    return blocks[1] | (blocks[2] << 8);
  }

  return undefined;
};
