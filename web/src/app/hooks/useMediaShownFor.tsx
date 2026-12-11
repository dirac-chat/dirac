import React, { createContext, ReactNode, useContext, useMemo } from 'react';
import { MediaClient, MediaShownFor, mediaShownFor } from '../utils/media/mediaClient';

const MediaShownForContext = createContext<MediaShownFor | undefined>(undefined);

/**
 * Names the event (or the room) the media inside are shown for, in the
 * addresses the apps' backend serves them at: it notes them beside what it
 * keeps, and drops them once that event is deleted or the room is left,
 * also when it no longer holds the event itself.
 */
export function MediaShownForProvider({
  roomId,
  eventId,
  children,
}: MediaShownFor & { children: ReactNode }) {
  const value = useMemo(() => ({ roomId, eventId }), [roomId, eventId]);
  return <MediaShownForContext.Provider value={value}>{children}</MediaShownForContext.Provider>;
}

/** What the media under a {@link MediaShownForProvider} are shown for. */
export const useMediaShownFor = (): MediaShownFor | undefined => useContext(MediaShownForContext);

/**
 * `mx`'s media addresses, naming what they are shown for under a
 * {@link MediaShownForProvider}; `mx` itself elsewhere. Only for building
 * addresses: the client itself stays the one every other use keys by.
 */
export const useShownMediaUrls = (
  mx: Pick<MediaClient, 'mxcUrlToHttp'>
): Pick<MediaClient, 'mxcUrlToHttp'> => {
  const shownFor = useMediaShownFor();
  return useMemo(() => {
    if (!shownFor) return mx;
    return {
      mxcUrlToHttp: (...args) => {
        const src = mx.mxcUrlToHttp(...args);
        return src === null ? null : mediaShownFor(src, shownFor);
      },
    };
  }, [mx, shownFor]);
};
