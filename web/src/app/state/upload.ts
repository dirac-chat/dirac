import { atom, useAtom } from 'jotai';
import { useCallback } from 'react';
import { TUploadContent } from '../utils/matrix';
import { UploadTask, uploadContent, useUploader } from '../utils/upload';

export type UploadProgress = { loaded: number; total: number };

export enum UploadStatus {
  Idle = 'idle',
  Loading = 'loading',
  Success = 'success',
  Error = 'error',
}

export type UploadIdle = {
  file: TUploadContent;
  status: UploadStatus.Idle;
};

export type UploadLoading = {
  file: TUploadContent;
  status: UploadStatus.Loading;
  task: UploadTask;
  /**
   * How much has gone up. Uploads do not report it yet, so it stays at
   * nothing until the upload is done.
   */
  progress: UploadProgress;
};

export type UploadSuccess = {
  file: TUploadContent;
  status: UploadStatus.Success;
  mxc: string;
};

export type UploadError = {
  file: TUploadContent;
  status: UploadStatus.Error;
  error: Error;
};

export type Upload = UploadIdle | UploadLoading | UploadSuccess | UploadError;

export type UploadAtomAction =
  | {
      // Back to Idle, so a driver (the outbox manager) can start the upload
      // over. Only meaningful for a finished upload — resetting a Loading one
      // would orphan its in-flight request.
      reset: true;
    }
  | {
      task: UploadTask;
    }
  | {
      progress: UploadProgress;
    }
  | {
      mxc: string;
    }
  | {
      error: Error;
    };

export const createUploadAtom = (file: TUploadContent) => {
  const baseUploadAtom = atom<Upload>({
    file,
    status: UploadStatus.Idle,
  });
  return atom<Upload, [UploadAtomAction], undefined>(
    (get) => get(baseUploadAtom),
    (get, set, update) => {
      const uploadState = get(baseUploadAtom);
      if ('reset' in update) {
        set(baseUploadAtom, {
          status: UploadStatus.Idle,
          file,
        });
        return;
      }
      if ('task' in update) {
        set(baseUploadAtom, {
          status: UploadStatus.Loading,
          file,
          task: update.task,
          progress: { loaded: 0, total: file.size },
        });
        return;
      }
      if ('progress' in update && uploadState.status === UploadStatus.Loading) {
        set(baseUploadAtom, {
          ...uploadState,
          progress: update.progress,
        });
        return;
      }
      if ('mxc' in update) {
        set(baseUploadAtom, {
          status: UploadStatus.Success,
          file,
          mxc: update.mxc,
        });
        return;
      }
      if ('error' in update) {
        set(baseUploadAtom, {
          status: UploadStatus.Error,
          file,
          error: update.error,
        });
      }
    }
  );
};
export type TUploadAtom = ReturnType<typeof createUploadAtom>;

export const useBindUploadAtom = (uploadAtom: TUploadAtom, encrypted?: boolean) => {
  const uploader = useUploader();
  const [upload, setUpload] = useAtom(uploadAtom);
  const { file } = upload;

  const startUpload = useCallback(
    () =>
      uploadContent(uploader, file, {
        encrypted,
        onTask: (task) => setUpload({ task }),
        onSuccess: (mxc) => setUpload({ mxc }),
        onError: (error) => setUpload({ error }),
      }),
    [uploader, file, encrypted, setUpload]
  );

  const cancelUpload = useCallback(() => {
    if (upload.status === UploadStatus.Loading) upload.task.cancel();
  }, [upload]);

  return {
    upload,
    startUpload,
    cancelUpload,
  };
};

export type TUploadAtomFamily = ((file: TUploadContent) => TUploadAtom) & {
  remove: (file: TUploadContent) => void;
};

/**
 * WeakMap-backed atom family keyed by File/Blob identity so finished or
 * discarded uploads can never be permanently retained in module state.
 */
export const createUploadAtomFamily = (): TUploadAtomFamily => {
  const atoms = new WeakMap<TUploadContent, TUploadAtom>();
  const family = ((file: TUploadContent) => {
    let existing = atoms.get(file);
    if (!existing) {
      existing = createUploadAtom(file);
      atoms.set(file, existing);
    }
    return existing;
  }) as TUploadAtomFamily;
  family.remove = (file: TUploadContent) => {
    atoms.delete(file);
  };
  return family;
};

export const createUploadFamilyObserverAtom = (
  uploadFamily: TUploadAtomFamily,
  uploads: TUploadContent[]
) => atom<Upload[]>((get) => uploads.map((upload) => get(uploadFamily(upload))));
export type TUploadFamilyObserverAtom = ReturnType<typeof createUploadFamilyObserverAtom>;
