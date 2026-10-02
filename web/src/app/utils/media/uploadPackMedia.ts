import type { MediaClient } from './mediaClient';
import type { Uploader } from '../upload';
import { registerPackMedia } from './packMediaRegistry';
import { PackImage } from '../../plugins/custom-emoji/types';
import { PreparedPackMedia } from './preparePackMedia';
import { putPackMedia } from '../pack-media-store';
import { buildMediaCacheKey, loadCachedMedia } from '../media-cache';
import { mxcUrlToHttp } from '../matrix';

/** What uploading pack images needs: the upload, and where media loads from. */
export type PackUploadClient = {
  media: Pick<MediaClient, 'mxcUrlToHttp'>;
  upload: Uploader;
};

// Scoped to a pack editing session. Only completed uploads are reused, so
// cancelling one item never aborts another item's shared upload.
export class PackUploadSession {
  private uploaded = new Map<string, string>();

  private tail: Promise<unknown> = Promise.resolve();

  upload(
    client: PackUploadClient,
    media: PreparedPackMedia,
    options: {
      controller: AbortController;
      maxBytes: number;
      authentication: boolean;
      existingMxc?: string;
      onProgress?: (percent: number) => void;
    }
  ): Promise<PackImage> {
    const run = this.tail.then(async () => {
      const { controller, maxBytes, authentication } = options;
      const { signal } = controller;
      const uploadFile = async (file: File): Promise<string> => {
        signal.throwIfAborted();
        if (file.size > maxBytes)
          throw new Error('File exceeds the server upload limit. Choose a smaller image.');
        const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
        const key = `${file.type}:${Array.from(new Uint8Array(digest), (b) =>
          b.toString(16).padStart(2, '0')
        ).join('')}`;
        signal.throwIfAborted();
        const cached = this.uploaded.get(key);
        if (cached) return cached;
        // The upload reports no progress on its way; it is there or not.
        const task = client.upload(file, {
          mimeType: file === media.file ? media.info.mimetype : file.type,
        });
        const giveUp = () => task.cancel();
        signal.addEventListener('abort', giveUp, { once: true });
        let contentUri: string;
        try {
          contentUri = await task.promise;
        } finally {
          signal.removeEventListener('abort', giveUp);
        }
        signal.throwIfAborted();
        options.onProgress?.(100);
        this.uploaded.set(key, contentUri);
        await putPackMedia(contentUri, file);
        const url = mxcUrlToHttp(client.media, contentUri, authentication);
        if (url) await loadCachedMedia('pack', buildMediaCacheKey({ url }), async () => file);
        return contentUri;
      };
      const url = options.existingMxc ?? (await uploadFile(media.file));
      const info = { ...media.info };
      if (media.thumbnail && media.thumbnail.file.size <= maxBytes) {
        try {
          info.thumbnail_url = await uploadFile(media.thumbnail.file);
          info.thumbnail_info = media.thumbnail.info;
        } catch {
          signal.throwIfAborted();
          // The canonical upload remains usable if only its preview failed.
        }
      }
      signal.throwIfAborted();
      registerPackMedia(url, info);
      return { url, info };
    });
    this.tail = run.catch(() => undefined);
    return run;
  }
}
