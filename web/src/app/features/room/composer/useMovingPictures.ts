import { useCallback, useEffect, useRef } from 'react';
import { useStore } from 'jotai';
import {
  getOutboxThumbnailClient,
  outboxAtom,
  registerOutboxThumbnailClient,
} from '../../../state/outbox';
import type { TUploadItem } from '../../../state/room/roomInputDrafts';
import {
  inspectAnimatedImageFile,
  shouldAttemptAnimatedThumbnailPreparation,
} from '../../../utils/media/animatedImage';
import { isRunningAnimatedThumbnailPrep } from '../../../utils/media/animatedThumbnailPolicy';
import type { AnimatedThumbnailPrepResult } from '../../../utils/media/animatedThumbnailTypes';
import { AnimatedThumbnailWorkerClient } from '../../../workers/AnimatedThumbnailWorkerClient';
import type { BoardItems } from './boardItems';

type Look = { file: Blob; change: BoardItems['change'] };

/** Whether anything is still to be found out, or made, for an item that nobody works on. */
const isToBeSeen = ({ file, animatedImage, animatedThumbnail }: TUploadItem): boolean =>
  file.type.startsWith('image') &&
  (!animatedImage || isRunningAnimatedThumbnailPrep(animatedThumbnail));

/**
 * Looks at each picture on the board, and has a small moving one made of those
 * that move and are large, so that it is ready when they are sent.
 */
export const useMovingPictures = (items: TUploadItem[], { change }: Pick<BoardItems, 'change'>) => {
  const store = useStore();
  /** What is seen to here, by the item: in every place the room's box has shown. */
  const looks = useRef(new Map<string, Look>());
  const client = useRef<AnimatedThumbnailWorkerClient>(undefined);

  const getClient = useCallback(() => {
    client.current ??= new AnimatedThumbnailWorkerClient(({ jobId, result }) => {
      const look = looks.current.get(jobId);
      look?.change(jobId, (item) =>
        item.file === look.file ? { ...item, animatedThumbnail: result } : item
      );
    });
    return client.current;
  }, []);

  const seeTo = useCallback(
    async ({ id, file }: TUploadItem) => {
      const look: Look = { file, change };
      const isCurrent = () => looks.current.get(id) === look;
      looks.current.set(id, look);
      const inspection = await inspectAnimatedImageFile(file).catch(() => undefined);
      if (!inspection || !isCurrent()) return;
      const isLarge = shouldAttemptAnimatedThumbnailPreparation(inspection);
      const animatedThumbnail: AnimatedThumbnailPrepResult = {
        status: isLarge ? 'queued' : 'idle',
      };
      change(id, (item) =>
        item.file === file ? { ...item, animatedImage: inspection, animatedThumbnail } : item
      );
      if (!isLarge) return;
      const maker = getClient();
      if (maker.has(id)) {
        // Of the file this one took the place of.
        maker.cancel(id);
        await maker.start(id, file);
        if (!isCurrent()) return;
      }
      maker.forget(id);
      maker.start(id, file);
    },
    [change, getClient]
  );

  useEffect(() => {
    items.forEach((item) => {
      // One that is still compressed, or asked about, may yet be another file.
      if (item.compression?.held || looks.current.get(item.id)?.file === item.file) return;
      if (isToBeSeen(item)) seeTo(item);
    });
  }, [items, seeTo]);

  /** Ends the work on files that are taken off the board. */
  const forget = useCallback((ids: string[]) => {
    ids.forEach((id) => {
      if (!looks.current.delete(id)) return;
      client.current?.cancel(id);
      client.current?.forget(id);
    });
  }, []);

  /** Leaves the work on an entry's files to its sending, which waits for it. */
  const handOver = useCallback(
    (entryId: string, sent: TUploadItem[]) => {
      if (!sent.some(({ file }) => file.type.startsWith('image'))) return;
      registerOutboxThumbnailClient(entryId, getClient());
      sent.forEach(({ id }) => looks.current.delete(id));
    },
    [getClient]
  );

  useEffect(() => {
    // Strict mode takes it down once for trial.
    const seen = looks.current;
    return () => {
      seen.clear();
      const leaving = client.current;
      client.current = undefined;
      if (!leaving) return;
      const isNeeded = store
        .get(outboxAtom)
        .some(({ id }) => getOutboxThumbnailClient(id) === leaving);
      // One that an entry still waits for ends by itself, once it has nothing to do.
      if (!isNeeded) leaving.terminate();
    };
  }, [store]);

  return { forget, handOver };
};
