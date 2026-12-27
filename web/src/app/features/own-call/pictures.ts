import { RefObject, useLayoutEffect, useRef, useState } from 'react';
import type { Rect } from './layout';

// The pictures of a call are not the page's: the app's native part shows them
// under the page (`CallPictures.kt`), which has an opening there. The page
// says where the opening is and where each picture goes in it, whenever that
// changes, and hears which pictures are there.

type Bridge = {
  postMessage: (message: string) => void;
  addEventListener: (type: 'message', listener: (event: { data: unknown }) => void) => void;
  removeEventListener: (type: 'message', listener: (event: { data: unknown }) => void) => void;
};

const bridgeOf = () => (window as Window & { __diracCallPictures?: Bridge }).__diracCallPictures;

export type PlacedPicture = {
  id: string;
  /** Within the stage. */
  at: Rect;
  radius: number;
  /** All of it is to be seen, as of a shared screen. */
  whole?: boolean;
};

const NONE: ReadonlySet<string> = new Set();

const CLEAR = /^(transparent|rgba\(.*, 0\))$/;

const hexOf = (color: string) => {
  const parts = color.match(/[\d.]+/g)?.slice(0, 3) ?? ['0', '0', '0'];
  return `#${parts.map((part) => Math.round(Number(part)).toString(16).padStart(2, '0')).join('')}`;
};

/**
 * Opens the page over `stage`: whatever has a color behind it keeps that
 * color everywhere but there.
 */
const openPage = (stage: HTMLElement) => {
  const grounds: { element: HTMLElement; color: string; had: string }[] = [];
  for (let at = stage.parentElement; at; at = at.parentElement) {
    const { backgroundColor } = getComputedStyle(at);
    if (!CLEAR.test(backgroundColor)) {
      grounds.push({ element: at, color: backgroundColor, had: at.style.background });
    }
  }
  return {
    color: hexOf(grounds[0]?.color ?? ''),
    cut: () => {
      const hole = stage.getBoundingClientRect();
      grounds.forEach(({ element, color }) => {
        const own = element.getBoundingClientRect();
        const left = hole.left - own.left;
        const top = hole.top - own.top;
        const right = Math.max(0, own.right - hole.right);
        const bottom = Math.max(0, own.bottom - hole.bottom);
        const paint = `linear-gradient(${color}, ${color})`;
        const middle = `${top}px / `;
        // eslint-disable-next-line no-param-reassign
        element.style.background = [
          `${paint} 0 0 / 100% ${Math.max(0, top)}px no-repeat border-box`,
          `${paint} 0 100% / 100% ${bottom}px no-repeat border-box`,
          `${paint} 0 ${middle}${Math.max(0, left)}px ${hole.height}px no-repeat border-box`,
          `${paint} 100% ${middle}${right}px ${hole.height}px no-repeat border-box`,
        ].join(', ');
      });
    },
    close: () =>
      grounds.forEach(({ element, had }) => {
        // eslint-disable-next-line no-param-reassign
        element.style.background = had;
      }),
  };
};

/**
 * On a phone the page lies over the list and slides aside from it: the list
 * then ends where the page begins, or it would show through the opening.
 */
const slidingPage = (stage: HTMLElement, moved: () => void) => {
  const page = stage.closest<HTMLElement>('[data-testid="client-content"]');
  const list = page?.previousElementSibling as HTMLElement | null | undefined;
  if (!page || !list) return { follow: () => undefined, stop: () => undefined };
  let frame: number | undefined;
  const everyFrame = () => {
    moved();
    frame = requestAnimationFrame(everyFrame);
  };
  const begin = (event: TransitionEvent) => {
    if (event.target === page && frame === undefined) everyFrame();
  };
  const end = (event: TransitionEvent) => {
    if (event.target !== page || frame === undefined) return;
    cancelAnimationFrame(frame);
    frame = undefined;
    moved();
  };
  // A finger moves it by its style, and what follows is a transition.
  const observer = new MutationObserver(moved);
  observer.observe(page, { attributeFilter: ['style'] });
  page.addEventListener('transitionrun', begin);
  page.addEventListener('transitionend', end);
  page.addEventListener('transitioncancel', end);
  return {
    follow: () => {
      const uncovered = page.getBoundingClientRect().left - list.getBoundingClientRect().left;
      list.style.clipPath = `inset(0 calc(100% - ${Math.max(0, uncovered)}px) 0 0)`;
    },
    stop: () => {
      observer.disconnect();
      page.removeEventListener('transitionrun', begin);
      page.removeEventListener('transitionend', end);
      page.removeEventListener('transitioncancel', end);
      if (frame !== undefined) cancelAnimationFrame(frame);
      list.style.clipPath = '';
    },
  };
};

/**
 * Shows `pictures`, the lowest first, in the opening `stage`, which can
 * scroll, while the page `shows`; the result names those that are there.
 * `look` is another one when the page's layout is, which the pictures stay
 * through.
 */
export const usePictures = (
  stage: RefObject<HTMLElement | null>,
  pictures: readonly PlacedPicture[],
  look: string,
  shows: boolean
): ReadonlySet<string> => {
  const [live, setLive] = useState(NONE);
  const latest = useRef(pictures);
  latest.current = pictures;
  const place = useRef<() => void>(undefined);

  useLayoutEffect(() => {
    const bridge = bridgeOf();
    if (!shows || !bridge) return undefined;
    const hear = ({ data }: { data: unknown }) => {
      const { live: there } = JSON.parse(String(data)) as { live?: string[] };
      if (there) setLive(new Set(there));
    };
    bridge.addEventListener('message', hear);
    return () => {
      bridge.removeEventListener('message', hear);
      bridge.postMessage(JSON.stringify({ tiles: [] }));
      setLive(NONE);
    };
  }, [shows]);

  useLayoutEffect(() => {
    const element = stage.current;
    const bridge = bridgeOf();
    if (!shows || !element || !bridge) return undefined;
    let page = openPage(element);
    let told = '';
    const tell = () => {
      page.cut();
      // eslint-disable-next-line @typescript-eslint/no-use-before-define
      sliding.follow();
      const { left: x, top: y, width: w, height: h } = element.getBoundingClientRect();
      const tiles = latest.current.map(({ id, at, radius, whole = false }) => ({
        id,
        x: x + at.left,
        y: y + at.top - element.scrollTop,
        w: at.width,
        h: at.height,
        radius,
        whole,
      }));
      const now = JSON.stringify({ stage: { x, y, w, h }, ground: page.color, tiles });
      if (now === told) return;
      told = now;
      bridge.postMessage(now);
    };
    const sliding = slidingPage(element, tell);
    place.current = tell;
    tell();
    const observer = new ResizeObserver(tell);
    // What moves it without changing its size changes something around it.
    for (let one: HTMLElement | null = element; one; one = one.parentElement) observer.observe(one);
    element.addEventListener('scroll', tell, { passive: true });
    // The theme's class comes after this effect, and before anything is painted.
    const theme = new MutationObserver(() => {
      page.close();
      page = openPage(element);
      tell();
    });
    theme.observe(document.documentElement, { attributeFilter: ['class'] });
    return () => {
      place.current = undefined;
      observer.disconnect();
      theme.disconnect();
      element.removeEventListener('scroll', tell);
      sliding.stop();
      page.close();
    };
  }, [stage, look, shows]);

  // In the same moment as the page's own part of the tiles.
  useLayoutEffect(() => place.current?.());

  return live;
};
