import { ReactNode, createContext, useContext } from 'react';

/** What the frame around a `lazyPlace` shows in it while its code loads. */
export const FrameWaitingContext = createContext<ReactNode>(null);

/** Shows it: the `Waiting` of a place that opens in frames of more than one kind. */
export function FrameWaiting() {
  return useContext(FrameWaitingContext);
}
