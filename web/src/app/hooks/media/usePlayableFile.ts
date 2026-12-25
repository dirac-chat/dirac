import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { useMediaClient } from '../useMediaClient';
import { useMediaShownFor, useShownMediaUrls } from '../useMediaShownFor';
import { decryptFile, downloadMedia } from '../../utils/matrix';
import {
  MediaClient,
  MediaShownFor,
  MediaTooLargeError,
  nativePlayableSrc,
  resumeNativePlayer,
} from '../../utils/media/mediaClient';
import { holdObjectUrl, objectUrlFor } from '../../utils/media/objectUrls';
import { receivedBlob } from '../../utils/media/receivedMedia';
import { FALLBACK_MIMETYPE } from '../../utils/mimeTypes';

export type PlayableFile = {
  url: string;
  mimeType?: string;
  encInfo?: EncryptedAttachmentInfo;
};

type Source = {
  mx: MediaClient;
  /** Its address for the page. */
  address: string | null;
  file: PlayableFile;
  shownFor: MediaShownFor | undefined;
};

/** What an element plays the file from: the apps' backend, or its bytes in the page. */
const playableSrc = async (
  { mx, address, file, shownFor }: Source,
  signal: AbortSignal
): Promise<string> => {
  const { url, mimeType = FALLBACK_MIMETYPE, encInfo } = file;
  const native = await nativePlayableSrc(mx, url, encInfo, signal, shownFor);
  if (native) return native;
  if (!address) throw new Error('Invalid media URL');
  const bytes = await downloadMedia(address, mx.getAccessToken(), signal);
  const plain = encInfo ? await decryptFile(await bytes.arrayBuffer(), mimeType, encInfo) : bytes;
  return objectUrlFor(receivedBlob(plain, 'playback'));
};

type State = {
  state: 'idle' | 'loading' | 'ready' | 'failed' | 'too-large';
  src?: string;
};

const IDLE: State = { state: 'idle' };

/** How often an element is put back on its feet before its file counts as broken. */
const REVIVALS = 3;

/**
 * The file of a sound or a film, which loads once it is asked for and is let go
 * with the component. `broken` is told when an element cannot play it.
 */
export const usePlayableFile = (file: PlayableFile) => {
  const mx = useMediaClient();
  const address = useShownMediaUrls(mx).mxcUrlToHttp(file.url);
  const shownFor = useMediaShownFor();
  const [state, setState] = useState<State>(IDLE);
  const loading = useRef<AbortController>(undefined);
  const asked = useRef<string>(undefined);
  const revived = useRef(0);

  // The message can come anew, with the same file: what plays plays on.
  const now = useRef<Source>({ mx, address, file, shownFor });
  now.current = { mx, address, file, shownFor };

  const drop = useCallback(() => {
    loading.current?.abort();
    asked.current = undefined;
    setState(IDLE);
  }, []);

  const load = useCallback(async () => {
    loading.current?.abort();
    const mine = new AbortController();
    loading.current = mine;
    revived.current = 0;
    const { signal } = mine;
    const source = now.current;
    const isNew = asked.current !== source.file.url;
    asked.current = source.file.url;
    // Another file takes the place of the last one at once.
    setState(({ src }) => ({ state: 'loading', src: isNew ? undefined : src }));
    try {
      const src = await playableSrc(source, signal);
      if (!signal.aborted) setState({ state: 'ready', src });
    } catch (error) {
      if (signal.aborted) return;
      setState({ state: error instanceof MediaTooLargeError ? 'too-large' : 'failed' });
    }
  }, []);

  const broken = useCallback(async (element: HTMLMediaElement) => {
    // An element that was let go has nothing to play.
    if (!element.getAttribute('src')) return;
    const signal = loading.current?.signal;
    revived.current += 1;
    if (revived.current <= REVIVALS && (await resumeNativePlayer(element, signal))) return;
    if (!signal?.aborted) setState({ state: 'failed' });
  }, []);

  useEffect(() => () => loading.current?.abort(), []);
  useEffect(() => {
    if (asked.current !== undefined && asked.current !== file.url) load();
  }, [file.url, load]);
  // An address that nobody holds goes soon.
  useLayoutEffect(() => (state.src ? holdObjectUrl(state.src) : undefined), [state.src]);

  return { ...state, load, drop, broken };
};

/** Frees what an element plays with, which it may hold on to once it is out of the page. */
export const letGoOfPlayer = (element: HTMLMediaElement): void => {
  element.pause();
  element.removeAttribute('src');
  element.load();
};
