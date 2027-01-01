import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { RunningCall } from '../../plugins/call/running';
import type { Person } from '../../plugins/own-call/engine';
import type { OwnCall, Stage } from '../../plugins/own-call/OwnCall';

/** The call as its own screen knows it: in a build with Dirac's own calls every one is. */
export const ownCall = (call: RunningCall): OwnCall => call as OwnCall;

/** Who is in the call, and what they do. */
export const useStage = (call: OwnCall): Stage =>
  useSyncExternalStore(
    useCallback((listener: () => void) => call.onStateChange(listener), [call]),
    () => call.stage
  );

/** The users who speak. */
export const useOwnSpeakers = (call: RunningCall, joined: boolean): Set<string> => {
  const { people } = useStage(ownCall(call));
  return useMemo(
    () => new Set(joined ? people.filter(({ speaks }) => speaks).map(({ userId }) => userId) : []),
    [people, joined]
  );
};

/** How long somebody speaks before they get the most room. */
const SPEAKS_MS = 1_000;

/**
 * Who has the most room in the spotlight: whoever spoke last, for as long as
 * nobody else does. It is somebody else than the user, if anybody is there.
 */
export const useSpotlit = (people: readonly Person[], on: boolean): string | undefined => {
  const [spotlit, setSpotlit] = useState<string>();
  const others = people.filter(({ own }) => !own);
  const current = others.find(({ id }) => id === spotlit);
  const speaker = current?.speaks ? undefined : others.find(({ speaks }) => speaks)?.id;
  useEffect(() => {
    if (!on || !speaker) return undefined;
    const timer = setTimeout(() => setSpotlit(speaker), SPEAKS_MS);
    return () => clearTimeout(timer);
  }, [on, speaker]);
  return on ? (current ?? others[0] ?? people[0])?.id : undefined;
};

/** `on`, once it has been so for `ms`; no longer at once. */
export const useLasting = (on: boolean, ms: number): boolean => {
  const [lasts, setLasts] = useState(false);
  useEffect(() => {
    if (!on) {
      setLasts(false);
      return undefined;
    }
    const timer = setTimeout(() => setLasts(true), ms);
    return () => clearTimeout(timer);
  }, [on, ms]);
  return on && lasts;
};

/** What an iPad's on-screen keyboard covers of the page (`pageStaysPut.ts`), in px. */
const keyboardCover = () =>
  parseFloat(document.documentElement.style.getPropertyValue('--keyboard-cover')) || 0;

/**
 * Whether the stage is wider than high without the on-screen keyboard; as it was while it only gets
 * lower or higher: one's own small picture does not turn for that.
 */
export const useSideways = (width: number, height: number): boolean => {
  const [kept, setKept] = useState({ width, sideways: width > height });
  if (kept.width === width) return kept.sideways;
  const next = { width, sideways: width > height + keyboardCover() };
  setKept(next);
  return next.sideways;
};

/**
 * How large an element is inside. One that is hidden has no size and keeps the one it had: who is
 * on the stage and their pictures are still there as it is shown again, however short that was.
 */
export const useSize = () => {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = element;
      if (element.getClientRects().length === 0) return;
      setSize((before) =>
        before.width === width && before.height === height ? before : { width, height }
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, ...size };
};
