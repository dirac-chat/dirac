/** What was heard last of the sounds and films in messages. */
let heard: HTMLMediaElement | undefined;

/**
 * Pauses the sound or film heard so far when another one starts, or is turned
 * on while it plays. One that is muted, as a film that starts by itself, goes
 * on beside the others.
 */
export const playAlone = (element: HTMLMediaElement): void => {
  if (element.paused || element.muted) return;
  if (heard && heard !== element && !heard.paused && !heard.muted) heard.pause();
  heard = element;
};
