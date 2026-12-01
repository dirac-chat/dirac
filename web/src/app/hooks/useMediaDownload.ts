import { useCallback } from 'react';
import { useSetAtom } from 'jotai';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { useMediaClient } from './useMediaClient';
import {
  DownloadTask,
  downloadTasksAtom,
  nextDownloadId,
  registerDownloadController,
  unregisterDownloadController,
} from '../state/downloads';
import { settingsAtom } from '../state/settings';
import { useSetting } from '../state/hooks/settings';
import {
  DownloadProgress,
  decryptFile,
  downloadMedia,
  downloadMediaWithProgress,
  tokenForSameOrigin,
} from '../utils/matrix';
import { getTauriFetch, isTauriApp, saveFile } from '../utils/desktop';
import { mayRetryOutsideWebview, nativeDecryptingSrc } from '../utils/media/mediaClient';
import { resolveDownloadName } from '../utils/downloadName';
import { FALLBACK_MIMETYPE } from '../utils/mimeTypes';

// How long a finished/cancelled bar lingers before removing itself.
const AUTO_DISMISS_MS = 4000;

// Native download fetch. Tries the webview fetch first (works for same-origin
// homeserver media, which sends permissive CORS, and for blob: URLs), then
// retries cross-origin http(s) URLs through the Tauri HTTP client, which runs in
// the native layer and isn't bound by the webview's CORS policy. This is what
// makes link-preview / linked gallery images downloadable on desktop & Android.
const fetchNativeMedia = async (
  src: string,
  accessToken: string | null | undefined,
  signal: AbortSignal,
  onProgress: (progress: DownloadProgress) => void
): Promise<Blob> => {
  try {
    return await downloadMediaWithProgress(src, { accessToken, signal, onProgress });
  } catch (err) {
    // A fetch-level failure (CORS, mixed-content) surfaces as a TypeError; HTTP
    // status errors throw a plain Error and shouldn't be retried. Only http(s)
    // URLs can go through the native client (not blob:/data:), and never the
    // backend's media scheme, whose addresses can carry an attachment's key.
    if (signal.aborted || !(err instanceof TypeError) || !mayRetryOutsideWebview(src)) {
      throw err;
    }
    const tauriFetch = await getTauriFetch();
    return downloadMediaWithProgress(src, {
      accessToken,
      signal,
      onProgress,
      fetchImpl: tauriFetch,
    });
  }
};

export type StartDownloadParams = {
  // A fetchable URL — an authenticated http(s) media URL or a blob: URL. Callers
  // that hold an mxc URL should resolve it with mxcUrlToHttp first.
  src: string;
  // When set, `src` points at the ciphertext and is decrypted after download.
  encInfo?: EncryptedAttachmentInfo;
  mimeType?: string;
  // Inputs for resolveDownloadName (the final on-disk filename).
  filename?: string;
  body?: string;
  // Deterministic per-upload id for the filename suffix (see mediaStableId).
  stableId?: string;
  // Original media URL for name/extension derivation (defaults to `src`).
  nameUrl?: string;
  kind?: 'image' | 'file';
};

export const useMediaDownload = (): ((params: StartDownloadParams) => void) => {
  const mx = useMediaClient();
  const setTasks = useSetAtom(downloadTasksAtom);
  const [suffixMode] = useSetting(settingsAtom, 'downloadFilenameSuffix');
  const [saveMode] = useSetting(settingsAtom, 'downloadSaveMode');

  const updateTask = useCallback(
    (id: string, patch: Partial<DownloadTask>) => {
      setTasks((tasks) => tasks.map((t) => (t.id === id ? { ...t, ...patch } : t)));
    },
    [setTasks]
  );

  const scheduleDismiss = useCallback(
    (id: string) => {
      window.setTimeout(() => {
        setTasks((tasks) => tasks.filter((t) => t.id !== id));
      }, AUTO_DISMISS_MS);
    },
    [setTasks]
  );

  // Web has no in-app progress bar by design — the browser shows its own
  // download UI, so the toast/fetch machinery is native-only. This mirrors the
  // pre-rewrite behavior exactly: fetch the resolved media and hand the blob to
  // the browser saver. Never fall back to navigating to the URL — for a
  // cross-origin image the browser ignores the `download` attribute and just
  // opens it in a tab, which is not a download.
  const runWebDownload = useCallback(
    async (params: StartDownloadParams) => {
      const token = tokenForSameOrigin(params.src, mx.getHomeserverUrl(), mx.getAccessToken());
      const downloaded = await downloadMedia(params.src, token);
      const blob = params.encInfo
        ? await decryptFile(
            await downloaded.arrayBuffer(),
            params.mimeType ?? FALLBACK_MIMETYPE,
            params.encInfo
          )
        : downloaded;
      const name = resolveDownloadName({
        filename: params.filename,
        body: params.body,
        mimeType: blob.type || params.mimeType,
        url: params.nameUrl ?? params.src,
        stableId: params.stableId,
        kind: params.kind ?? 'image',
        suffixMode,
      });
      await saveFile(blob, name);
    },
    [mx, suffixMode]
  );

  return useCallback(
    (params: StartDownloadParams) => {
      if (!isTauriApp()) {
        runWebDownload(params).catch((err) => {
          // eslint-disable-next-line no-console
          console.error('Media download failed', err);
        });
        return;
      }

      const id = nextDownloadId();
      const controller = new AbortController();
      registerDownloadController(id, controller);

      const initialName = params.filename ?? params.body ?? 'file';
      setTasks((tasks) => [
        { id, filename: initialName, status: 'downloading', received: 0 },
        ...tasks,
      ]);

      const run = async () => {
        try {
          // The backend decrypts an encrypted file itself when it serves it.
          const decrypting = params.encInfo
            ? nativeDecryptingSrc(params.src, params.encInfo)
            : undefined;
          const src = decrypting ?? params.src;
          const downloaded = await fetchNativeMedia(
            src,
            tokenForSameOrigin(src, mx.getHomeserverUrl(), mx.getAccessToken()),
            controller.signal,
            ({ received, total }) => updateTask(id, { received, total })
          );

          let blob = downloaded;
          if (decrypting) {
            blob = downloaded.slice(0, downloaded.size, params.mimeType ?? FALLBACK_MIMETYPE);
          } else if (params.encInfo) {
            blob = await decryptFile(
              await downloaded.arrayBuffer(),
              params.mimeType ?? FALLBACK_MIMETYPE,
              params.encInfo
            );
          }

          const name = resolveDownloadName({
            filename: params.filename,
            body: params.body,
            mimeType: blob.type || params.mimeType,
            url: params.nameUrl ?? params.src,
            stableId: params.stableId,
            kind: params.kind ?? 'image',
            suffixMode,
          });
          updateTask(id, { filename: name });

          const saved = await saveFile(blob, name, { mode: saveMode });
          if (!saved) {
            // User dismissed the native Save As picker — treat as a cancel.
            updateTask(id, { status: 'cancelled' });
          } else {
            updateTask(id, { status: 'done' });
          }
          scheduleDismiss(id);
        } catch (err) {
          if (controller.signal.aborted) {
            updateTask(id, { status: 'cancelled' });
            scheduleDismiss(id);
          } else {
            updateTask(id, {
              status: 'error',
              error: err instanceof Error ? err.message : 'Download failed',
            });
          }
        } finally {
          unregisterDownloadController(id);
        }
      };

      run();
    },
    [mx, setTasks, updateTask, scheduleDismiss, suffixMode, saveMode, runWebDownload]
  );
};
