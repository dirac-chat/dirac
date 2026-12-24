import { useCallback } from 'react';
import { useSetAtom } from 'jotai';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { backendRuns, otherSitesAskedBy, otherSitesFetchedBy } from '../host/ways';
import { useMediaClient } from './useMediaClient';
import {
  DownloadTask,
  downloadTasksAtom,
  nextDownloadId,
  registerDownloadController,
  unregisterDownloadController,
} from '../state/downloads';
import { useSetting } from '../state/preferences';
import {
  DownloadProgress,
  decryptFile,
  downloadMediaWithProgress,
  isSameOrigin,
  tokenForSameOrigin,
} from '../utils/matrix';
import { getTauriFetch, nativeDestinationFor, saveFile } from '../utils/desktop';
import {
  fetchedByBackendOnFailure,
  isNativeMediaSrc,
  mayRetryOutsideWebview,
  nativeDecryptingSrc,
} from '../utils/media/mediaClient';
import {
  fetchThroughRefusal,
  prepareServedDownload,
  servedLinkedSrc,
} from '../utils/media/browserDownload';
import {
  nativeBeginDownload,
  nativeCancelSave,
  nativeDownload,
  nativeSaveBytes,
  nativeSaveDownload,
} from '../utils/nativeSave';
import { namingType, resolveDownloadName, shownFileName } from '../utils/downloadName';
import { FALLBACK_MIMETYPE } from '../utils/mimeTypes';

// How long a finished/canceled bar lingers before removing itself.
const AUTO_DISMISS_MS = 4000;

// How long a download in a browser may take to start before the page shows
// that it is on its way.
const SLOW_START_MS = 800;

// What the web client says of a picture whose website keeps it to itself: a
// page with no backend of its own can neither read nor save it.
const LINKED_REFUSED =
  'its website does not let other sites download it. Open the link to save it from there.';

/** A picture on another site that could not be saved, which `openUrl` shows in the browser. */
class LinkedNotSaved extends Error {
  constructor(reason: string, readonly openUrl: string) {
    super(reason);
    this.name = 'LinkedNotSaved';
  }
}

// Native download fetch. Tries the webview fetch first (works for same-origin
// homeserver media, which sends permissive CORS, and for blob: URLs). On the
// desktop it then retries the homeserver's own http(s) addresses through the
// Tauri HTTP client, which runs in the native layer and isn't bound by the
// webview's CORS policy. In both apps, a linked picture the page cannot fetch
// is downloaded and saved by the backend under its rules for linked pictures
// (see `fetchedByBackendOnFailure` and `run` below).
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
    // Only the homeserver's own addresses (those given its token) go through
    // the native HTTP client: a linked picture is fetched by the backend, under
    // its rules for linked pictures (see `run` below).
    if (
      signal.aborted ||
      !(err instanceof TypeError) ||
      !accessToken ||
      !mayRetryOutsideWebview(src)
    ) {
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
  title?: string;
  // Deterministic per-upload id for the filename suffix (see mediaStableId).
  stableId?: string;
  // Original media URL for name/extension derivation (defaults to `src`).
  nameUrl?: string;
  kind?: 'image' | 'file';
  // The size the event gives, which a native download checks the file against.
  size?: number;
};

/**
 * The address of the whole file a native media address shows: a thumbnail's
 * address names the file it was made from, which is what the user saves.
 */
const wholeFileSrc = (src: string): string => {
  const url = new URL(src);
  const segments = url.pathname.split('/');
  // [..., account, kind, server, media ID]: from the root in the apps,
  // after `/_dirac/media` on a Dirac server.
  const kind = segments.length - 3;
  if (segments.length >= 5 && segments[kind] === 'thumbnail') {
    segments[kind] = 'download';
    url.pathname = segments.join('/');
    url.search = '';
  }
  return url.toString();
};

/**
 * The address the apps' backend downloads an attachment from, decrypting it
 * when `encInfo` is given; undefined when the page must fetch it itself (a
 * picture it already holds, a link preview's image from another site).
 */
const nativeDownloadSrc = (params: StartDownloadParams): string | undefined => {
  if (!isNativeMediaSrc(params.src)) return undefined;
  if (!params.encInfo) return wholeFileSrc(params.src);
  return nativeDecryptingSrc(params.src, params.encInfo);
};

/** A download asked for; `src` is null where the message has no address to download from. */
export type DownloadRequest = Omit<StartDownloadParams, 'src'> & { src: string | null };

export const useMediaDownload = (): ((params: DownloadRequest) => void) => {
  const mx = useMediaClient();
  const setTasks = useSetAtom(downloadTasksAtom);
  const [suffixMode] = useSetting('downloadNames');
  const [saveMode] = useSetting('downloadPlace');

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

  // The browser shows a download's progress itself, so a page in one shows a
  // bar only while the download takes long to start (a homeserver that
  // refuses for a moment is asked again), and when it did not start: a
  // browser names no reason, or shows nothing at all.
  const runInBrowser = useCallback(
    async (filename: string, start: (signal: AbortSignal) => Promise<void>) => {
      const id = nextDownloadId();
      const controller = new AbortController();
      registerDownloadController(id, controller);
      const show = (task: Pick<DownloadTask, 'status' | 'error' | 'openUrl'>) =>
        setTasks((tasks) => [
          { id, filename, received: 0, ...task },
          ...tasks.filter((t) => t.id !== id),
        ]);
      const waiting = window.setTimeout(() => show({ status: 'downloading' }), SLOW_START_MS);
      try {
        await start(controller.signal);
        setTasks((tasks) => tasks.filter((t) => t.id !== id));
      } catch (err) {
        if (!controller.signal.aborted) {
          show({
            status: 'error',
            error: err instanceof Error ? err.message : String(err ?? 'Download failed'),
            openUrl: err instanceof LinkedNotSaved ? err.openUrl : undefined,
          });
        }
      } finally {
        window.clearTimeout(waiting);
        unregisterDownloadController(id);
      }
    },
    [setTasks]
  );

  // The page fetches the media and hands it to the browser to save. Never
  // fall back to navigating to the address: for a picture on another site
  // the browser ignores the `download` attribute and just opens it in a tab,
  // which is not a download.
  const runWebDownload = useCallback(
    async (params: StartDownloadParams, signal: AbortSignal) => {
      const homeserver = mx.getHomeserverUrl();
      const token = tokenForSameOrigin(params.src, homeserver, mx.getAccessToken());
      const downloaded = await downloadMediaWithProgress(params.src, {
        accessToken: token,
        signal,
        fetchImpl: (src, init) =>
          fetchThroughRefusal(src, init, { ofHomeserver: isSameOrigin(src, homeserver) }),
      });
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
        title: params.title,
        mimeType: namingType(blob.type, params.mimeType),
        url: params.nameUrl ?? params.src,
        stableId: params.stableId,
        kind: params.kind ?? 'image',
        suffixMode,
      });
      if (signal.aborted) return;
      await saveFile(blob, name);
    },
    [mx, suffixMode]
  );

  // The program that served the page (a Dirac server, or the desktop app for
  // its browser tab) streams the whole file, decrypted, as a download of the
  // browser's own: it never passes through the page. It is started first, so
  // that the page can say why when it cannot be had.
  const runServedDownload = useCallback(
    async (params: StartDownloadParams, address: string, signal: AbortSignal) => {
      const prepared = await prepareServedDownload(address, signal);
      if (signal.aborted) return;
      const name = resolveDownloadName({
        filename: params.filename,
        body: params.body,
        title: params.title,
        mimeType: prepared.type ?? params.mimeType,
        url: params.nameUrl ?? params.src,
        stableId: params.stableId,
        kind: params.kind ?? 'image',
        suffixMode,
      });
      const link = document.createElement('a');
      link.href = prepared.addressFor(name);
      link.download = name;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      link.remove();
    },
    [suffixMode]
  );

  const startInBrowser = useCallback(
    async (params: StartDownloadParams, signal: AbortSignal) => {
      const served = backendRuns() === 'server';
      const src = served ? nativeDownloadSrc(params) : undefined;
      if (src) {
        await runServedDownload(params, src, signal);
        return;
      }
      const linked =
        !params.encInfo &&
        fetchedByBackendOnFailure(params.src) &&
        !isSameOrigin(params.src, window.location.origin) &&
        !isSameOrigin(params.src, mx.getHomeserverUrl());
      // A Dirac server's page connects to its server alone.
      if (served && linked && otherSitesFetchedBy() === 'server') {
        await runServedDownload(params, servedLinkedSrc(params.src), signal);
        return;
      }
      // The app asks for its browser tab. What it cannot have, the user may
      // open: the page's own request would tell the site the tab's address.
      if (linked && otherSitesAskedBy() === 'server') {
        await runServedDownload(params, servedLinkedSrc(params.src), signal).catch((err) => {
          throw new LinkedNotSaved(err instanceof Error ? err.message : String(err), params.src);
        });
        return;
      }
      try {
        await runWebDownload(params, signal);
      } catch (err) {
        // A fetch-level failure (CORS) of a picture on another site.
        if (signal.aborted || !linked || !(err instanceof TypeError)) throw err;
        throw new Error(LINKED_REFUSED);
      }
    },
    [mx, runServedDownload, runWebDownload]
  );

  return useCallback(
    ({ src: asked, ...rest }: DownloadRequest) => {
      const initialName = shownFileName(rest.filename ?? rest.body ?? rest.title ?? 'file');
      if (!asked) {
        const id = nextDownloadId();
        const error = 'the message names no file that can be downloaded';
        setTasks((tasks) => [
          { id, filename: initialName, status: 'error', received: 0, error },
          ...tasks,
        ]);
        return;
      }
      const params: StartDownloadParams = { ...rest, src: asked };
      // The apps save it themselves; a page has its browser download it.
      if (backendRuns() !== 'app') {
        runInBrowser(initialName, (signal) => startInBrowser(params, signal));
        return;
      }

      const id = nextDownloadId();
      const controller = new AbortController();
      registerDownloadController(id, controller);

      setTasks((tasks) => [
        { id, filename: initialName, status: 'downloading', received: 0 },
        ...tasks,
      ]);

      const nameFor = (mimeType: string | undefined) =>
        resolveDownloadName({
          filename: params.filename,
          body: params.body,
          title: params.title,
          mimeType,
          url: params.nameUrl ?? params.src,
          stableId: params.stableId,
          kind: params.kind ?? 'image',
          suffixMode,
        });

      // The backend downloads the attachment to disk and saves it where the
      // user picks: the file never passes through the page.
      const runNative = async (src: string): Promise<boolean> => {
        const handle = await nativeBeginDownload(src, params.size);
        const cancel = () => {
          nativeCancelSave(handle).catch(() => undefined);
        };
        if (controller.signal.aborted) cancel();
        controller.signal.addEventListener('abort', cancel);
        try {
          const downloaded = await nativeDownload(handle, ({ received, total }) =>
            updateTask(id, { received, total: total ?? undefined })
          );
          // A linked picture over plain http asks where to save it first, and
          // the user closed that dialog: nothing was downloaded.
          if (downloaded.dismissed) return false;
          const name = nameFor(namingType(downloaded.contentType, params.mimeType));
          updateTask(id, { filename: name, received: downloaded.size, total: downloaded.size });
          return (
            (await nativeSaveDownload(handle, name, nativeDestinationFor(saveMode))) === 'saved'
          );
        } finally {
          controller.signal.removeEventListener('abort', cancel);
        }
      };

      // Media the page fetches itself, then hands to the backend to save.
      const runInPage = async (): Promise<boolean> => {
        const downloaded = await fetchNativeMedia(
          params.src,
          tokenForSameOrigin(params.src, mx.getHomeserverUrl(), mx.getAccessToken()),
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

        const name = nameFor(namingType(blob.type, params.mimeType));
        updateTask(id, { filename: name });
        return (await nativeSaveBytes(blob, name, nativeDestinationFor(saveMode))) === 'saved';
      };

      const run = async () => {
        try {
          const nativeSrc = nativeDownloadSrc(params);
          const saved = nativeSrc
            ? await runNative(nativeSrc)
            : await runInPage().catch((err) => {
                // A fetch-level failure (CORS) of a linked picture in the
                // desktop or Android app: the backend fetches and saves it
                // instead. The homeserver's own addresses are not linked.
                if (
                  controller.signal.aborted ||
                  !(err instanceof TypeError) ||
                  params.encInfo ||
                  !fetchedByBackendOnFailure(params.src) ||
                  tokenForSameOrigin(params.src, mx.getHomeserverUrl(), mx.getAccessToken())
                ) {
                  throw err;
                }
                return runNative(params.src);
              });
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
              error: err instanceof Error ? err.message : String(err ?? 'Download failed'),
            });
          }
        } finally {
          unregisterDownloadController(id);
        }
      };

      run();
    },
    [mx, setTasks, updateTask, scheduleDismiss, suffixMode, saveMode, runInBrowser, startInBrowser]
  );
};
