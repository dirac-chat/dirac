import { BANNER_MAX } from '../../utils/media/avatarSource';
import { PreparedPackMedia, preparePackMedia } from '../../utils/media/preparePackMedia';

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
