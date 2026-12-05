import { useCallback, useEffect, useMemo, useState } from 'react';
import { CallEmbed } from '../plugins/call';
import { useMutationObserver } from './useMutationObserver';
import { isUserId } from '../utils/matrix';
import { useRoomCall } from './useCall';
import { useCallJoined } from './useCallEmbed';
import { speakersOf } from '../features/call-status/entries';

/** Element Call's tiles, the elements it outlines while their user speaks. */
const TILES = '[data-video-fit]';

/**
 * The users Element Call shows as speaking in `callEmbed`'s frame: read
 * again from all of its tiles whenever one changes, and none for a frame
 * that replaced another until its own tiles say so.
 */
export const useCallSpeakers = (callEmbed: CallEmbed): Set<string> => {
  const [speaking, setSpeaking] = useState<{ embed: CallEmbed; speakers: Set<string> }>();
  // EC redraws its tiles when someone joins or leaves.
  const callMembers = useRoomCall(callEmbed.roomId)?.devices;
  const joined = useCallJoined(callEmbed);

  const videoContainers = useMemo(() => {
    if (callMembers && joined) return callEmbed.document?.querySelectorAll(TILES);
    return undefined;
  }, [callEmbed, callMembers, joined]);

  const readAll = useCallback(() => {
    const tiles = [...(callEmbed.document?.querySelectorAll<HTMLElement>(TILES) ?? [])].map(
      (el) => {
        const style = callEmbed.iframe.contentWindow?.getComputedStyle(el, '::before');
        return {
          speaking: !!style && style.getPropertyValue('background-image') !== 'none',
          label: el.querySelector('[aria-label]')?.getAttribute('aria-label'),
        };
      }
    );
    setSpeaking({ embed: callEmbed, speakers: speakersOf(tiles, isUserId) });
  }, [callEmbed]);

  const mutationObserver = useMutationObserver(readAll);

  useEffect(() => {
    videoContainers?.forEach((element) => {
      mutationObserver.observe(element, {
        attributes: true,
        attributeFilter: ['class', 'style'],
      });
    });
    if (videoContainers) readAll();

    return () => {
      mutationObserver.disconnect();
    };
  }, [videoContainers, mutationObserver, readAll]);

  return useMemo(
    () => (speaking?.embed === callEmbed ? speaking.speakers : new Set<string>()),
    [speaking, callEmbed]
  );
};
