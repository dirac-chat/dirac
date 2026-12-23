import React, { CSSProperties, Suspense, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { toRem } from 'folds';
import { LazyPartCatcher, lazyPart } from '../../../components/lazy-part';
import { SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { usePageVisible } from '../../../hooks/usePageVisible';
import { useMobileNavOpenValue } from '../../../state/mobileNav';
import { turnChristmas, useChristmas } from '../../../state/christmas';
import { Snowed } from '../../../styles/christmas.css';
import * as css from './ChristmasTab.css';

// Nothing of the snow is loaded without the theme.
const Snowfall = lazyPart<{ fresh: boolean }>(() =>
  import('../../../features/snowfall/Snowfall').then((module) => module.Snowfall)
);

const NAME = 'Christmas theme';
/** After the app has come up, when an eye is free for the corner. */
const HELLO_AFTER = 900;
/** As long as the greeting's last light (`ChristmasTab.css.ts`). */
const HELLO_LASTS = 3200;
const FLURRY_LASTS = 7000;

// The rail is mounted afresh with each account's client: once per start.
let greeted = false;

/** Whether the button greets now: once, when it is first in sight. */
const useHello = (present: boolean): boolean => {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const railOpen = useMobileNavOpenValue();
  const inSight = usePageVisible() && present && (!phone || railOpen);
  const [hello, setHello] = useState(false);
  useEffect(() => {
    if (!inSight || greeted) return undefined;
    let end: number | undefined;
    let frame: number | undefined;
    const begin = window.setTimeout(() => {
      setHello(true);
      // Its time runs from the frame that draws it, also where a slow start
      // holds that frame up; until then it has greeted nobody.
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => {
          greeted = true;
          end = window.setTimeout(() => setHello(false), HELLO_LASTS);
        });
      });
    }, HELLO_AFTER);
    return () => {
      window.clearTimeout(begin);
      window.clearTimeout(end);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      setHello(false);
    };
  }, [inSight]);
  return hello;
};

const LIGHTS: [x: number, y: number, color: string][] = [
  [12.6, 32, '#FF5A54'],
  [20.4, 30.4, '#FFD15C'],
  [28, 32.4, '#7CC4FF'],
  [16, 23.6, '#7CC4FF'],
  [24, 22.6, '#FF5A54'],
  [20, 15.6, '#FFD15C'],
];
const STAR =
  'M20 0.8L21.8 4.5L25.9 5L22.9 7.8L23.7 11.8L20 9.8L16.3 11.8L17.1 7.8L14.1 5L18.2 4.5Z';

function Tree() {
  return (
    <svg className={css.Tree} viewBox="0 0 40 40" aria-hidden focusable="false">
      <g className={css.Branches}>
        <rect x="18" y="33" width="4" height="5.6" rx="1" fill="#8A5A3B" />
        <path d="M18.4 18.6Q20 16.6 21.6 18.6L33.2 32Q35 35 32 35H8Q5 35 6.8 32Z" fill="#1D7249" />
        <path
          d="M18.4 12.2Q20 10.2 21.6 12.2L30.6 24Q32.2 26.8 29.4 26.8H10.6Q7.8 26.8 9.4 24Z"
          fill="#25885A"
        />
        <path
          d="M18.4 7.4Q20 5.4 21.6 7.4L27.6 16.2Q29 18.8 26.4 18.8H13.6Q11 18.8 12.4 16.2Z"
          fill="#30A06C"
        />
        {LIGHTS.map(([x, y, color]) => (
          <circle key={`${x}`} cx={x} cy={y} r="1.8" fill={color} opacity="0.7" />
        ))}
        {LIGHTS.map(([x, y, color], index) => (
          <g key={`${x}`} className={css.Light} style={{ '--turn': index } as CSSProperties}>
            <circle cx={x} cy={y} r="3.6" fill={color} opacity="0.35" />
            <circle cx={x} cy={y} r="1.9" fill={color} />
          </g>
        ))}
        <radialGradient id="christmas-shine">
          <stop offset="0.25" stopColor="#FFD75E" stopOpacity="0.65" />
          <stop offset="1" stopColor="#FFD75E" stopOpacity="0" />
        </radialGradient>
        <circle className={css.Shine} cx="20" cy="6.6" r="10" fill="url(#christmas-shine)" />
        <g className={css.Rays} stroke="#FFC93C" strokeWidth="1.5" strokeLinecap="round">
          <path d="M20 -5.4V-2.6M8.6 1.6L11 3.2M31.4 1.6L29 3.2M9.6 13L12 11.4M30.4 13L28 11.4" />
        </g>
        <path
          className={css.Star}
          d={STAR}
          fill="#FFC93C"
          stroke="#FFC93C"
          strokeWidth="1"
          strokeLinejoin="round"
        />
      </g>
    </svg>
  );
}

const spread = (index: number, by: number) => (index * by) % 1;
const FLAKES = Array.from({ length: 44 }, (_, index) => {
  const size = 7 + spread(index, 0.618) * 13;
  return {
    size,
    style: {
      left: `${(spread(index, 0.7549) * 104 - 2).toFixed(1)}%`,
      width: toRem(size),
      height: toRem(size),
      // The larger ones are nearer: they fall faster.
      animationDuration: `${Math.round(5200 - size * 110)}ms`,
      animationDelay: `${Math.round(spread(index, 0.5698) * 1900)}ms`,
      '--drift': `${Math.round(spread(index, 0.3247) * 160 - 60)}px`,
      '--turn': `${Math.round(spread(index, 0.41) * 300 - 150)}deg`,
    } as CSSProperties,
  };
});

/** Snow over the whole window for a few seconds; it takes no pointer. */
function Flurry() {
  return createPortal(
    <div className={css.Flurry} data-testid="christmas-flurry" aria-hidden>
      {FLAKES.map(({ size, style }, index) => (
        // eslint-disable-next-line react/no-array-index-key
        <svg key={index} className={css.Flake} style={style} viewBox="-10 -10 20 20">
          {size > 13 ? (
            <g stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" fill="none">
              {[0, 60, 120].map((angle) => (
                <path
                  key={angle}
                  transform={`rotate(${angle})`}
                  d="M0 -8.6V8.6M-2.6 -7.4L0 -4.8L2.6 -7.4M-2.6 7.4L0 4.8L2.6 7.4"
                />
              ))}
            </g>
          ) : (
            <circle r="5" fill="currentColor" />
          )}
        </svg>
      ))}
    </div>,
    document.body
  );
}

/**
 * The tree at the foot of the rail that turns the Christmas theme on and
 * off, while there is one (`state/christmasSeason.ts`).
 */
export function ChristmasTab() {
  const christmas = useChristmas();
  const on = christmas === 'on';
  const hello = useHello(christmas !== 'over');
  const [flurry, setFlurry] = useState(0);

  useEffect(() => {
    if (!flurry) return undefined;
    const timer = window.setTimeout(() => setFlurry(0), FLURRY_LASTS);
    return () => window.clearTimeout(timer);
  }, [flurry]);

  const toggle = useCallback(() => {
    turnChristmas(!on);
    setFlurry((last) => (on ? 0 : last + 1));
  }, [on]);

  if (christmas === 'over') return null;
  return (
    <div className={`${css.Corner} ${Snowed}`}>
      {on && (
        <div className={css.Above}>
          <LazyPartCatcher fallback={() => null}>
            <Suspense fallback={null}>
              <Snowfall fresh={flurry > 0} />
            </Suspense>
          </LazyPartCatcher>
        </div>
      )}
      <SidebarItem
        as="button"
        type="button"
        aria-label={NAME}
        aria-pressed={on}
        data-christmas-tab
        data-hello={hello}
        onClick={toggle}
      >
        <SidebarItemTooltip tooltip={NAME}>
          {(triggerRef) => (
            <span ref={triggerRef} className={css.Tile}>
              <Tree />
            </span>
          )}
        </SidebarItemTooltip>
      </SidebarItem>
      {on && flurry > 0 && <Flurry key={flurry} />}
    </div>
  );
}
