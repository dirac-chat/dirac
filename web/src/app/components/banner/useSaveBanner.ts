import { useAskUploadLimit } from '../../hooks/useAskUploadLimit';
import { useMediaClient } from '../../hooks/useMediaClient';
import { useSetBanner } from '../../hooks/useProfile';
import { avatarGeneration, avatarSessionActive } from '../../utils/media/avatarSession';
import { seedBanner } from '../../utils/media/bannerMedia';
import type { PreparedPackMedia } from '../../utils/media/preparePackMedia';
import { useUploader } from '../../utils/upload';
import { prepareBanner } from './prepareBanner';

/** A banner on its way to the homeserver; what is done of it is not done twice. */
export type BannerUpload = {
  file: File;
  moving: boolean;
  prepared?: Pick<PreparedPackMedia, 'file' | 'info'>;
  mxc?: string;
};

/**
 * Takes a picture all the way to being the account's banner, saying how far
 * it is. Called again with the same upload it goes on where it failed.
 */
export const useSaveBanner = () => {
  const media = useMediaClient();
  const uploader = useUploader();
  const askLimit = useAskUploadLimit();
  const set = useSetBanner();
  return async (upload: BannerUpload, signal: AbortSignal, say: (step: string) => void) => {
    const generation = avatarGeneration();
    const check = () => {
      signal.throwIfAborted();
      if (!avatarSessionActive(media, generation)) throw new Error('The account has changed.');
    };
    /* eslint-disable no-param-reassign -- the upload remembers what is done of it */
    check();
    upload.prepared ??= await prepareBanner(upload.file, upload.moving, signal);
    check();
    const { file, info } = upload.prepared;
    const limit = await askLimit();
    check();
    if (file.size > limit) {
      throw new Error('This picture exceeds your homeserver’s upload limit. Choose a smaller one.');
    }
    if (!upload.mxc) {
      say('Uploading…');
      const task = uploader(file, {
        mimeType: info.mimetype || file.type,
        onProgress: ({ loaded, total }) => {
          if (signal.aborted || total <= 0) return;
          say(`Uploading, ${Math.floor((Math.min(loaded, total) / total) * 100)}%`);
        },
      });
      signal.addEventListener('abort', task.cancel);
      try {
        upload.mxc = await task.promise;
      } finally {
        signal.removeEventListener('abort', task.cancel);
      }
      check();
    }
    // Spares fetching what is here; without it the picture is fetched.
    await seedBanner(media, upload.mxc, file).catch(() => undefined);
    check();
    say('Saving…');
    await set(upload.mxc);
    /* eslint-enable no-param-reassign */
  };
};
