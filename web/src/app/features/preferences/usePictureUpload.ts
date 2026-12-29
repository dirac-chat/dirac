import { useCallback, useEffect, useRef, useState } from 'react';
import { useAskUploadLimit } from '../../hooks/useAskUploadLimit';
import { useMediaClient } from '../../hooks/useMediaClient';
import { selectFile } from '../../utils/dom';
import { avatarGeneration, avatarSessionActive } from '../../utils/media/avatarSession';
import { seedAvatarMedia } from '../../utils/media/loadAvatarMedia';
import { prepareAvatarMedia } from '../../utils/media/prepareAvatarMedia';
import type { PreparedPackMedia } from '../../utils/media/preparePackMedia';
import { useUploader } from '../../utils/upload';
import { reasonOf } from './useAct';

/** A picture on its way to the homeserver; what is done of it is not done twice. */
type Upload = { file: File; prepared?: PreparedPackMedia; mxc?: string };

/**
 * Takes a picture from the user's files to where it is used: made smaller
 * where nothing is lost by it, uploaded, and handed to `save` as its `mxc:`
 * address. A failure keeps what is done, for `retry`.
 */
export const usePictureUpload = (save: (mxc: string) => Promise<unknown>) => {
  const media = useMediaClient();
  const uploader = useUploader();
  const askLimit = useAskUploadLimit();
  const [step, setStep] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const upload = useRef<Upload>(undefined);
  const running = useRef<AbortController>(undefined);
  const latest = useRef(save);
  latest.current = save;
  // Nothing goes on for a page that is gone.
  useEffect(() => () => running.current?.abort(), []);

  const go = useCallback(async () => {
    const now = upload.current;
    if (!now) return;
    running.current?.abort();
    const controller = new AbortController();
    running.current = controller;
    const { signal } = controller;
    const generation = avatarGeneration();
    const check = () => {
      signal.throwIfAborted();
      if (!avatarSessionActive(media, generation)) throw new Error('The account has changed.');
    };
    setProblem(undefined);
    try {
      setStep('Preparing the picture…');
      const prepared =
        now.prepared ?? (await prepareAvatarMedia(now.file, { optimize: true, signal }));
      check();
      now.prepared = prepared;
      const limit = await askLimit();
      check();
      if (prepared.file.size > limit) {
        throw new Error(
          'This picture exceeds your homeserver’s upload limit. Choose a smaller one.'
        );
      }
      if (!now.mxc) {
        setStep('Uploading…');
        const task = uploader(prepared.file, {
          mimeType: prepared.info.mimetype || prepared.file.type,
          onProgress: ({ loaded, total }) => {
            if (signal.aborted || total <= 0) return;
            setStep(`Uploading, ${Math.floor((Math.min(loaded, total) / total) * 100)}%`);
          },
        });
        signal.addEventListener('abort', task.cancel);
        try {
          now.mxc = await task.promise;
        } finally {
          signal.removeEventListener('abort', task.cancel);
        }
        check();
      }
      // Spares fetching what is here; without it the picture is fetched.
      await seedAvatarMedia(media, now.mxc, prepared.file, true, generation).catch(() => undefined);
      check();
      setStep('Saving…');
      await latest.current(now.mxc);
      check();
      upload.current = undefined;
      setStep(undefined);
    } catch (error) {
      if (signal.aborted) return;
      setStep(undefined);
      setProblem(reasonOf(error));
    }
  }, [media, uploader, askLimit]);

  const start = useCallback(
    (file: File) => {
      upload.current = { file };
      return go();
    },
    [go]
  );
  const choose = useCallback(async () => {
    const file = await selectFile('image/*');
    if (file) await start(file);
  }, [start]);
  const cancel = useCallback(() => {
    running.current?.abort();
    upload.current = undefined;
    setStep(undefined);
    setProblem(undefined);
  }, []);

  return {
    /** What is being done now, in words. */
    step,
    problem,
    /** Asks for a file and takes it whole. */
    choose,
    /** Takes a file that is there already. */
    start,
    /** Goes on where it failed. */
    retry: go,
    cancel,
  };
};
