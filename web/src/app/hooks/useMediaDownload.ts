import { useCallback } from 'react';
import { useSetAtom } from 'jotai';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { useMatrixClient } from './useMatrixClient';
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
} from '../utils/matrix';
import { isTauriApp, saveFile } from '../utils/desktop';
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
    // URLs can go through the native client (not blob:/data:).
    if (signal.aborted || !(err instanceof TypeError) || !/^https?:/i.test(src)) {
      throw err;
    }
    const { fetch: tauriFetch } = await import('@tauri-apps/plugin-http');
    return downloadMediaWithProgress(src, {
      accessToken,
      signal,
      onProgress,
      fetchImpl: tauriFetch as unknown as typeof fetch,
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
  const mx = useMatrixClient();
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
  // download UI, so the toast/fetch machinery is native-only. Here we fetch only
  // when we must read bytes in the page (auth'd or encrypted media, both
  // same-origin so CORS allows it) and otherwise hand the URL straight to the
  // browser. A fetch that fails on a cross-origin link-preview/gallery image
  // (no CORS headers) falls back to the same native browser download.
  const runWebDownload = useCallback(
    async (params: StartDownloadParams) => {
      try {
        const downloaded = await downloadMedia(params.src, mx.getAccessToken());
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
      } catch (err) {
        // Encrypted media can't be browser-downloaded (it's ciphertext that only
        // we can decrypt), so a failure there is terminal.
        if (params.encInfo) throw err;
        // Otherwise this is almost certainly a cross-origin fetch blocked by
        // CORS. Let the browser download the URL directly the way it did before
        // the progress-bar rewrite — no fetch, no CORS.
        const name = resolveDownloadName({
          filename: params.filename,
          body: params.body,
          mimeType: params.mimeType,
          url: params.nameUrl ?? params.src,
          stableId: params.stableId,
          kind: params.kind ?? 'image',
          suffixMode,
        });
        await saveFile(params.src, name);
      }
    },
    [mx, suffixMode]
  );

  return useCallback(
    (params: StartDownloadParams) => {
      if (!isTauriApp()) {
        runWebDownload(params);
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
          const downloaded = await fetchNativeMedia(
            params.src,
            mx.getAccessToken(),
            controller.signal,
            ({ received, total }) => updateTask(id, { received, total })
          );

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
