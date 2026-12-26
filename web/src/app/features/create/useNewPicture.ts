import { useCallback, useMemo, useRef, useState } from 'react';
import { useSquarePicture } from '../../components/crop';
import { useAskUploadLimit } from '../../hooks/useAskUploadLimit';
import { useMediaClient } from '../../hooks/useMediaClient';
import { useObjectURL } from '../../hooks/useObjectURL';
import { avatarGeneration } from '../../utils/media/avatarSession';
import { seedAvatarMedia } from '../../utils/media/loadAvatarMedia';
import { prepareAvatarMedia } from '../../utils/media/prepareAvatarMedia';
import { useUploader } from '../../utils/upload';

/**
 * A picture for a room that is not there yet: it is shown at once and
 * uploaded only when the room is made. What was uploaded is not uploaded
 * again when making the room is tried once more. `box` asks for the part of
 * the picture to use, and stands beside the form.
 */
export const useNewPicture = () => {
  const media = useMediaClient();
  const uploader = useUploader();
  const askLimit = useAskUploadLimit();
  const [file, setFile] = useState<File>();
  const shown = useObjectURL(file);
  const uploaded = useRef<{ file: File; mxc: string }>(undefined);

  const { choose, box } = useSquarePicture(setFile);
  const remove = useCallback(() => setFile(undefined), []);

  const upload = useMemo(() => {
    if (!file) return undefined;
    return async () => {
      if (uploaded.current?.file === file) return uploaded.current.mxc;
      const generation = avatarGeneration();
      const prepared = await prepareAvatarMedia(file, {
        optimize: true,
        signal: new AbortController().signal,
      });
      if (prepared.file.size > (await askLimit())) {
        throw new Error(
          'This picture exceeds your homeserver’s upload limit. Choose a smaller one.'
        );
      }
      const mxc = await uploader(prepared.file, {
        mimeType: prepared.info.mimetype || prepared.file.type,
      }).promise;
      uploaded.current = { file, mxc };
      // Spares fetching what is here; without it the picture is fetched.
      await seedAvatarMedia(media, mxc, prepared.file, true, generation).catch(() => undefined);
      return mxc;
    };
  }, [file, media, uploader, askLimit]);

  return { shown, choose, box, remove, upload };
};
