import { useCallback, useEffect, useState } from 'react';
import { hostFileUrl } from '../../backend/hostFile';
import { decodeHeicPreview } from '../utils/media/codecs/heicCodec';
import {
  isHeicOrNot,
  PREVIEW_SIZE,
  previewKind,
  previewTurn,
  videoStill,
} from '../utils/media/filePreview';

/**
 * - `loading`: the preview is being made (a quiet placeholder);
 * - `image`: an address the webview can draw;
 * - `none`: nothing to draw: a file icon with the name.
 */
export type FilePreview =
  | { state: 'loading' }
  | { state: 'image'; url: string }
  | { state: 'none' };

type Shown = {
  preview: FilePreview;
  /** Object URLs made for this preview, let go once it is replaced. */
  urls: string[];
};

const LOADING: Shown = { preview: { state: 'loading' }, urls: [] };
const NONE: Shown = { preview: { state: 'none' }, urls: [] };

/**
 * A preview of a file about to be sent. A picture the webview draws itself
 * is shown from the file; a HEIC is decoded small in its worker; a video
 * gives a still frame. When the webview can't draw what it was given, call
 * `onError` (an `<img>`'s): the file is then tried as a HEIC by its bytes,
 * and failing that it has no preview, never a broken one.
 *
 * A preview on screen stays until the next one is ready (the staged HEIC
 * becoming its JPEG), never turning back into the placeholder.
 */
export const useFilePreview = (
  file: Blob | undefined,
  maxSize = PREVIEW_SIZE
): { preview: FilePreview; onError: () => void } => {
  const [shown, setShown] = useState<Shown>(LOADING);
  // How often the webview failed to draw what this file was shown as.
  const [failed, setFailed] = useState<{ file?: Blob; times: number }>({ times: 0 });
  const failures = failed.file === file ? failed.times : 0;

  // The URLs of a preview are let go once another has replaced it on
  // screen, or the component is gone.
  useEffect(() => {
    const { urls } = shown;
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
  }, [shown]);

  useEffect(() => {
    if (!file || failures >= 2) {
      setShown(NONE);
      return undefined;
    }
    let cancelled = false;
    // Made here but not (yet) shown: let go when this run ends.
    const pending: string[] = [];
    const show = (url: string, urls: string[]) => {
      if (cancelled) {
        urls.forEach((one) => URL.revokeObjectURL(one));
        return;
      }
      urls.forEach((one) => {
        const at = pending.indexOf(one);
        if (at >= 0) pending.splice(at, 1);
      });
      setShown({ preview: { state: 'image', url }, urls });
    };
    const none = () => {
      if (!cancelled) setShown(NONE);
    };
    const inTurn = <T>(job: () => Promise<T>): Promise<T> =>
      previewTurn(() => (cancelled ? Promise.reject(new Error('gone')) : job()));
    const urlOf = (blob: Blob): string => {
      const url = hostFileUrl(blob) ?? URL.createObjectURL(blob);
      if (url.startsWith('blob:')) pending.push(url);
      return url;
    };
    const keep = (blob: Blob) => {
      if (cancelled) return;
      const url = urlOf(blob);
      show(url, [url]);
    };

    // A broken picture on screen is replaced at once; a good one stays
    // until the next is ready.
    setShown((current) => (failures > 0 || current.preview.state !== 'image' ? LOADING : current));
    (async () => {
      // After the webview failed to draw it, only a HEIC by its bytes is left.
      let kind = await previewKind(file);
      if (failures > 0) kind = (await isHeicOrNot(file)) ? 'heic' : 'none';
      if (cancelled) return;
      if (kind === 'image') {
        const url = urlOf(file);
        show(url, url.startsWith('blob:') ? [url] : []);
      } else if (kind === 'heic') {
        inTurn(() => decodeHeicPreview(file, maxSize)).then(keep, none);
      } else if (kind === 'video') {
        const src = urlOf(file);
        inTurn(() => videoStill(src, maxSize)).then(keep, none);
      } else {
        none();
      }
    })().catch(none);

    return () => {
      cancelled = true;
      pending.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [file, failures, maxSize]);

  const onError = useCallback(() => {
    setFailed((current) => ({
      file,
      times: (current.file === file ? current.times : 0) + 1,
    }));
  }, [file]);

  return { preview: shown.preview, onError };
};
