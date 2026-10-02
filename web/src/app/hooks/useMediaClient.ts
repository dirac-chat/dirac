import { createContext, useCallback, useContext } from 'react';
import { MediaClient } from '../utils/media/mediaClient';

const MediaClientContext = createContext<MediaClient | null>(null);

export const MediaClientProvider = MediaClientContext.Provider;

/** The account the media loaders fetch for. */
export const useMediaClient = (): MediaClient => {
  const client = useContext(MediaClientContext);
  if (!client) throw new Error('No media client provided!');
  return client;
};

/**
 * Turns `mxc://` URIs into addresses that load: a square thumbnail of the
 * given size, or the original without one.
 */
export const useMediaUrl = () => {
  const client = useMediaClient();
  return useCallback(
    (mxc: string | undefined, size?: number): string | undefined => {
      if (!mxc) return undefined;
      return (
        (size === undefined
          ? client.mxcUrlToHttp(mxc)
          : client.mxcUrlToHttp(mxc, size, size, 'crop')) ?? undefined
      );
    },
    [client]
  );
};
