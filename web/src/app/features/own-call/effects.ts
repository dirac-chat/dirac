import { useEffect, useRef } from 'react';
import type { Person } from '../../plugins/own-call/engine';
import type { CallScreenSettings } from './settings';

type Note = { frequency: number; start: number; length: number };

/** Pitch, start and length in seconds. */
const NOTES = {
  hand: [
    { frequency: 523, start: 0, length: 0.12 },
    { frequency: 784, start: 0.13, length: 0.2 },
  ],
  reaction: [{ frequency: 988, start: 0, length: 0.14 }],
  comes: [
    { frequency: 440, start: 0, length: 0.14 },
    { frequency: 587, start: 0.12, length: 0.26 },
  ],
  goes: [
    { frequency: 587, start: 0, length: 0.14 },
    { frequency: 440, start: 0.12, length: 0.26 },
  ],
  rings: [{ frequency: 440, start: 0, length: 1 }],
} satisfies Record<string, Note[]>;
const RINGS_EVERY_MS = 3_000;
const LOUDEST = 0.3;

/** Plays them; the result stops them sooner. */
const play = (notes: Note[], volume: number): (() => void) => {
  let context: AudioContext;
  try {
    context = new AudioContext();
  } catch {
    // An engine without Web Audio, or with too many of these.
    return () => undefined;
  }
  const stop = () => {
    if (context.state !== 'closed') context.close().catch(() => undefined);
  };
  const now = context.currentTime;
  notes.forEach(({ frequency, start, length }, index) => {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = 'triangle';
    oscillator.frequency.value = frequency;
    // In and out softly, so that nothing clicks.
    gain.gain.setValueAtTime(0, now + start);
    gain.gain.linearRampToValueAtTime(LOUDEST * volume, now + start + 0.02);
    gain.gain.linearRampToValueAtTime(0, now + start + length);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(now + start);
    oscillator.stop(now + start + length);
    if (index === notes.length - 1) oscillator.onended = stop;
  });
  return stop;
};

/**
 * Sounds as somebody comes or goes, and as somebody else raises a hand or
 * reacts, while the call is `heard` and the user has not turned them off.
 */
export const useCallEffects = (
  people: readonly Person[],
  reactions: Readonly<Record<string, string>>,
  { sounds, soundsVolume, reactions: shown }: CallScreenSettings,
  heard: boolean
) => {
  const before = useRef<{ there: Set<string>; hands: Set<string>; reactions: typeof reactions }>(
    undefined
  );
  useEffect(() => {
    // What is there as one comes into the call is not news.
    if (!people.some(({ own }) => own)) return;
    const others = people.filter(({ own }) => !own);
    const there = new Set(people.map(({ id }) => id));
    const hands = new Set(others.filter(({ hand }) => hand !== undefined).map(({ id }) => id));
    const was = before.current;
    before.current = { there, hands, reactions };
    if (!heard || !sounds) return;
    if (!was || [...there].some((id) => !was.there.has(id))) play(NOTES.comes, soundsVolume);
    else if ([...was.there].some((id) => !there.has(id))) play(NOTES.goes, soundsVolume);
    if (!was) return;
    if ([...hands].some((id) => !was.hands.has(id))) play(NOTES.hand, soundsVolume);
    const reacts = others.some(({ id }) => reactions[id] && !was.reactions[id]);
    if (shown && reacts) play(NOTES.reaction, soundsVolume);
  }, [people, reactions, sounds, soundsVolume, shown, heard]);
};

/** The tone a caller hears again and again while the other one is rung. */
export const useRinging = (on: boolean, volume: number) => {
  useEffect(() => {
    if (!on) return undefined;
    let stop = play(NOTES.rings, volume);
    const timer = setInterval(() => {
      stop = play(NOTES.rings, volume);
    }, RINGS_EVERY_MS);
    return () => {
      clearInterval(timer);
      stop();
    };
  }, [on, volume]);
};
