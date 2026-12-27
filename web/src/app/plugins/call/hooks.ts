import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { CallEmbed } from './CallEmbed';
import type { CallControlSnapshot, RefusedDevices } from './CallControl';
import type { RunningControl } from './running';
import { isUserId } from '../../utils/matrix';
import { SpeakerTile, speakersOf } from '../../features/call-status/entries';

/** What the buttons of a call show now. */
export const useCallControlState = (control: RunningControl): CallControlSnapshot =>
  useSyncExternalStore(control.subscribe, control.getSnapshot);

/** The devices the call does not get, for as long as the user is told of it. */
export const useRefusedDevices = (control: RunningControl): RefusedDevices =>
  useCallControlState(control).refused;

/** Whether a phone call holds the call. */
export const useHeldCall = (control: RunningControl): boolean => useCallControlState(control).held;

/** Whether it does, and nothing of the user is sent any more. */
export const useSilentCall = (control: RunningControl): boolean =>
  useCallControlState(control).silent;

/** Element Call's tile of one person; the line around it is a picture while they speak. */
const TILE = '[data-video-fit]';

/** Whose tile it is: the picture in it is named by the user's ID. */
const userOf = (tile: HTMLElement): string | undefined =>
  Array.from(
    tile.querySelectorAll('[aria-label]'),
    (one) => one.getAttribute('aria-label') ?? ''
  ).find(isUserId);

const tilesOf = (page: Document): SpeakerTile[] =>
  Array.from(page.querySelectorAll<HTMLElement>(TILE), (tile) => {
    const image = page.defaultView?.getComputedStyle(tile, '::before').backgroundImage;
    const speaking = !!image && image !== 'none';
    return { speaking, label: speaking ? userOf(tile) : undefined };
  });

const NOBODY: ReadonlySet<string> = new Set();
const same = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && Array.from(a).every((one) => b.has(one));

/**
 * Who speaks in the call, read from its tiles whenever they change, once for
 * each picture the window draws at most; of a new frame nobody, until its own
 * tiles say so.
 */
export const useCallSpeakers = (embed: CallEmbed, joined: boolean): Set<string> => {
  const [read, setRead] = useState({ embed, speakers: NOBODY });

  useEffect(() => {
    const page = joined ? embed.page : undefined;
    if (!page?.body) return undefined;
    let next: number | undefined;
    const look = () => {
      next = undefined;
      const speakers = speakersOf(tilesOf(page), isUserId);
      setRead((before) =>
        before.embed === embed && same(before.speakers, speakers) ? before : { embed, speakers }
      );
    };
    const observer = new MutationObserver(() => {
      next ??= requestAnimationFrame(look);
    });
    observer.observe(page.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'aria-label', 'data-video-fit'],
    });
    look();
    return () => {
      observer.disconnect();
      if (next !== undefined) cancelAnimationFrame(next);
    };
  }, [embed, joined]);

  const current = joined && read.embed === embed ? read.speakers : NOBODY;
  return useMemo(() => new Set(current), [current]);
};
