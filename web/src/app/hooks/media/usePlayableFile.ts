import { useCallback, useEffect, useRef, useState } from 'react';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { useMediaClient } from '../useMediaClient';
import { useMediaShownFor } from '../useMediaShownFor';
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

/** What an element plays the file from: the apps' backend, or its bytes in the page. */
const playableSrc = async (
  mx: MediaClient,
  { url, mimeType = FALLBACK_MIMETYPE, encInfo }: PlayableFile,
  shownFor: MediaShownFor | undefined,
  signal: AbortSignal
): Promise<string> => {
  const native = await nativePlayableSrc(mx, url, encInfo, signal, shownFor);
  if (native) return native;
  const address = mx.mxcUrlToHttp(url);
  if (!address) throw new Error('Invalid media URL');
  const bytes = await downloadMedia(address, mx.getAccessToken(), signal);
  const plain = encInfo
    ? await decryptFile(await bytes.arrayBuffer(), mimeType, encInfo)
    : bytes.slice(0, bytes.size, mimeType);
  return objectUrlFor(receivedBlob(plain, 'playback'));
};

type State = {
  state: 'idle' | 'loading' | 'ready' | 'failed' | 'too-large';
  src?: string;
};

const IDLE: State = { state: 'idle' };

/**
 * The file of a sound or a film, which loads once it is asked for and is let go
 * with the component. `broken` is told when an element cannot play it.
 */
export const usePlayableFile = (file: PlayableFile) => {
  const mx = useMediaClient();
  const shownFor = useMediaShownFor();
  const [state, setState] = useState<State>(IDLE);
  const loading = useRef<AbortController>(undefined);
  const asked = useRef<string>(undefined);

  // The message can come anew, with the same file: what plays plays on.
  const now = useRef({ mx, file, shownFor });
  now.current = { mx, file, shownFor };

  const drop = useCallback(() => {
    loading.current?.abort();
    asked.current = undefined;
    setState(IDLE);
  }, []);

  const load = useCallback(async () => {
    loading.current?.abort();
    const mine = new AbortController();
    loading.current = mine;
    const { signal } = mine;
    const { mx: client, file: wanted, shownFor: event } = now.current;
    asked.current = wanted.url;
    setState(({ src }) => ({ state: 'loading', src }));
    try {
      const src = await playableSrc(client, wanted, event, signal);
      if (!signal.aborted) setState({ state: 'ready', src });
    } catch (error) {
      if (signal.aborted) return;
      setState({ state: error instanceof MediaTooLargeError ? 'too-large' : 'failed' });
    }
  }, []);

  const broken = useCallback(async (element: HTMLMediaElement) => {
    const signal = loading.current?.signal;
    if (await resumeNativePlayer(element, signal)) return;
    if (!signal?.aborted) setState({ state: 'failed' });
  }, []);

  useEffect(() => () => loading.current?.abort(), []);
  useEffect(() => {
    if (asked.current !== undefined && asked.current !== file.url) load();
  }, [file.url, load]);
  // An address that nobody holds goes soon.
  useEffect(() => (state.src ? holdObjectUrl(state.src) : undefined), [state.src]);

  return { ...state, load, drop, broken };
};
