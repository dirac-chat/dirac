import { useCallback, useContext, useEffect, useId, useRef } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import { useAccount, useSignIn } from '../../../backend/hooks';
import { useAskUploadLimit } from '../../hooks/useAskUploadLimit';
import { useMediaClient } from '../../hooks/useMediaClient';
import { selectFile } from '../../utils/dom';
import { avatarGeneration, avatarSessionActive } from '../../utils/media/avatarSession';
import { seedAvatarMedia } from '../../utils/media/loadAvatarMedia';
import { prepareAvatarMedia } from '../../utils/media/prepareAvatarMedia';
import type { PreparedPackMedia } from '../../utils/media/preparePackMedia';
import { useUploader } from '../../utils/upload';
import { ReadFailuresContext } from '../room/NoticeToasts';
import { reasonOf } from './useAct';

/** Whose picture it is: its upload goes on when the page is left. */
export type PictureOf = { id: string; name: string };

/** A picture on its way to the homeserver; what is done of it is not done twice. */
type Upload = {
  file: File;
  prepared?: PreparedPackMedia;
  mxc?: string;
  running?: AbortController;
};
const uploads = new Map<string, Upload>();

/** How far each is, or why it failed, for the pages that show it. */
type Said = { step?: string; problem?: string };
const saidAtom = atom<Record<string, Said>>({});

/** How many pages show each now: what fails while none does is told elsewhere. */
const shown = new Map<string, number>();

const giveUp = (key: string) => {
  uploads.get(key)?.running?.abort();
  uploads.delete(key);
};

/**
 * Takes a picture from the user's files to where it is used: made smaller
 * where nothing is lost by it, uploaded, and handed to `save` as its `mxc:`
 * address. A failure keeps what is done, for `retry`. Without `of` nothing
 * goes on for a page that is gone.
 */
export const usePictureUpload = (save: (mxc: string) => Promise<unknown>, of?: PictureOf) => {
  const media = useMediaClient();
  const uploader = useUploader();
  const askLimit = useAskUploadLimit();
  const reportFailure = useContext(ReadFailuresContext);
  const account = useAccount();
  const signIn = useSignIn();
  const own = useId();
  const lasts = of !== undefined;
  const key = of ? JSON.stringify(['picture', signIn ?? account, of.id]) : own;
  const { step, problem } = useAtomValue(saidAtom)[key] ?? {};
  const setSaid = useSetAtom(saidAtom);
  const latest = useRef({ save, name: of?.name });
  latest.current = { save, name: of?.name };

  const say = useCallback(
    (now?: Said) =>
      setSaid((all) => {
        if (now) return { ...all, [key]: now };
        if (!(key in all)) return all;
        return Object.fromEntries(Object.entries(all).filter(([other]) => other !== key));
      }),
    [setSaid, key]
  );

  useEffect(() => {
    // It says here itself what failed.
    reportFailure(key);
    shown.set(key, (shown.get(key) ?? 0) + 1);
    return () => {
      shown.set(key, (shown.get(key) ?? 1) - 1);
      if (lasts) return;
      giveUp(key);
      say();
    };
  }, [key, lasts, say, reportFailure]);

  const go = useCallback(async () => {
    const now = uploads.get(key);
    if (!now) return;
    now.running?.abort();
    const controller = new AbortController();
    now.running = controller;
    const { signal } = controller;
    const generation = avatarGeneration();
    const check = () => {
      signal.throwIfAborted();
      if (!avatarSessionActive(media, generation)) throw new Error('The account has changed.');
    };
    reportFailure(key);
    try {
      say({ step: 'Preparing the picture…' });
      const prepared =
        now.prepared ?? (await prepareAvatarMedia(now.file, { optimize: true, signal }));
      check();
      now.prepared = prepared;
      const limit = await askLimit();
      check();
      if (prepared.file.size > limit) {
        throw new Error('This picture is larger than your homeserver takes. Choose a smaller one.');
      }
      if (!now.mxc) {
        say({ step: 'Uploading…' });
        const task = uploader(prepared.file, {
          mimeType: prepared.info.mimetype || prepared.file.type,
          onProgress: ({ loaded, total }) => {
            if (signal.aborted || total <= 0) return;
            say({ step: `Uploading, ${Math.floor((Math.min(loaded, total) / total) * 100)}%` });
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
      say({ step: 'Saving…' });
      await latest.current.save(now.mxc);
      check();
      uploads.delete(key);
      say();
    } catch (error) {
      if (signal.aborted) return;
      const reason = reasonOf(error);
      say({ problem: reason });
      if (shown.get(key)) return;
      reportFailure(key, {
        message: `The picture of ${latest.current.name} was not changed. ${reason}`,
        retry: () => go(),
        lasts: true,
      });
    }
  }, [key, say, media, uploader, askLimit, reportFailure]);

  const choose = useCallback(
    async (chosen?: () => void) => {
      const file = await selectFile('image/*');
      if (!file) return;
      chosen?.();
      giveUp(key);
      uploads.set(key, { file });
      await go();
    },
    [key, go]
  );
  const cancel = useCallback(() => {
    giveUp(key);
    say();
  }, [key, say]);

  return {
    /** What is being done now, in words. */
    step,
    problem,
    choose,
    /** Goes on where it failed. */
    retry: go,
    cancel,
  };
};
