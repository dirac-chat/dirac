import { useMemo } from 'react';
import { BackendClient } from '../../backend/client';
import { useAccount, useBackend } from '../../backend/hooks';
import { UploadProgress } from '../../backend/protocol.gen';

/** An upload in flight. */
export type UploadTask = {
  /** Resolves to the `mxc://` address of the file. */
  promise: Promise<string>;
  /**
   * Gives up on the upload: the backend stops sending it, and the promise
   * rejects with an `AbortError`.
   */
  cancel(): void;
};

export type UploadOptions = {
  /**
   * The media type the homeserver stores the file under; the file's own
   * when absent. An encrypted file says nothing about what it holds.
   */
  mimeType?: string;
  /** Hears how many bytes went to the homeserver, as they go. */
  onProgress?: (progress: { loaded: number; total: number }) => void;
};

/** Uploads a file to the account's homeserver. */
export type Uploader = (file: Blob, options?: UploadOptions) => UploadTask;

export const ENCRYPTED_MIME_TYPE = 'application/octet-stream';

const aborted = () => new DOMException('Aborted', 'AbortError');

export const makeUploader =
  (backend: BackendClient, account: string): Uploader =>
  (file, options) => {
    let cancelled = false;
    let abandon: ((reason: unknown) => void) | undefined;
    // Names the upload, for its progress and for stopping it.
    const progress = window.crypto.randomUUID();

    const upload = async (): Promise<string> => {
      const ref = await backend.stage(file, account);
      // Dropped unless the upload took it: canceled first, or refused before.
      const release = () => backend.discard(ref, account);
      if (cancelled) {
        release();
        throw aborted();
      }
      const onProgress = options?.onProgress;
      const stopListening = onProgress
        ? backend.onEvent((event) => {
            if (event.kind !== 'uploadProgress' || event.account !== account) return;
            const data = event.data as UploadProgress;
            if (data.progress !== progress || cancelled) return;
            onProgress({ loaded: data.current, total: data.total });
          })
        : undefined;
      try {
        const { url } = await backend.request(
          'media.upload',
          { file: ref, mimeType: options?.mimeType || file.type || ENCRYPTED_MIME_TYPE, progress },
          account
        );
        return url;
      } finally {
        stopListening?.();
        release();
      }
    };

    const promise = new Promise<string>((resolve, reject) => {
      abandon = reject;
      upload().then((url) => {
        if (!cancelled) resolve(url);
      }, reject);
    });

    return {
      promise,
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        abandon?.(aborted());
        // Stops the request itself; one that has not started yet never does.
        backend.request('media.cancelUpload', { progress }, account).catch(() => undefined);
      },
    };
  };

/** The uploader of the account this part of the UI shows. */
export const useUploader = (): Uploader => {
  const backend = useBackend();
  const account = useAccount();
  return useMemo(() => makeUploader(backend, account), [backend, account]);
};

export type ContentUploadOptions = {
  /** The file is ciphertext: it is stored without a telling media type. */
  encrypted?: boolean;
  onTask?: (task: UploadTask) => void;
  onSuccess: (mxc: string) => void;
  onError: (error: Error) => void;
};

/** Uploads a file and reports how it went through callbacks. */
export const uploadContent = async (
  uploader: Uploader,
  file: Blob,
  options: ContentUploadOptions
): Promise<void> => {
  const { encrypted, onTask, onSuccess, onError } = options;
  const task = uploader(file, { mimeType: encrypted ? ENCRYPTED_MIME_TYPE : undefined });
  onTask?.(task);
  try {
    onSuccess(await task.promise);
  } catch (error) {
    onError(error instanceof Error ? error : new Error(String(error)));
  }
};
