import React, { CSSProperties, useEffect, useRef, useSyncExternalStore } from 'react';
import { SidebarItem, SidebarItemTooltip } from '../../components/sidebar';
import { createChoice } from './choice';
import { letItSnow } from './snow';
import * as css from './Snowfall.css';

const NAME = 'Snowfall';

const choice = createChoice({
  storage: () => window.localStorage,
  onStored: (run) => window.addEventListener('storage', (event) => run(event.key)),
});

const ARMS = [0, 60, 120, 180, 240, 300];
const FLAKES: [x: number, aside: string][] = [
  [13, '-3px'],
  [20.5, '2px'],
  [27, '4px'],
];

function Crystal({ arrives }: { arrives: boolean }) {
  return (
    <svg
      className={`${css.Crystal} ${arrives ? css.Arrives : ''}`}
      viewBox="0 0 40 40"
      aria-hidden
      focusable="false"
    >
      <radialGradient id="snowfall-glow">
        <stop offset="0.1" stopColor="#8FD0FA" stopOpacity="0.42" />
        <stop offset="1" stopColor="#8FD0FA" stopOpacity="0" />
      </radialGradient>
      <circle className={css.Glow} cx="20" cy="20" r="19" fill="url(#snowfall-glow)" />
      <g className={css.Arms} strokeWidth="2">
        {ARMS.map((angle) => (
          <path
            key={angle}
            transform={`rotate(${angle} 20 20)`}
            d="M20 20V6.4M16.6 7.6L20 11L23.4 7.6M17 12.9L20 15.9L23 12.9"
          />
        ))}
      </g>
      {FLAKES.map(([x, aside], index) => (
        <circle
          key={x}
          className={css.Falling}
          style={{ '--turn': index, '--aside': aside } as CSSProperties}
          cx={x}
          cy="31"
          r="1.5"
        />
      ))}
    </svg>
  );
}

/**
 * The crystal over the Christmas tree that turns the falling snow off and
 * on, and the snow itself while it is on. `fresh`: the theme was turned on
 * just now, and the snow begins with it.
 */
export function Snowfall({ fresh }: { fresh: boolean }) {
  const falls = useSyncExternalStore(choice.subscribe, choice.get);
  // Turned on here, it begins now, however long the theme has been on.
  const first = useRef(true);
  useEffect(() => {
    if (!falls) return undefined;
    return letItSnow(first.current && !fresh);
    // Only its being turned on or off begins or ends it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [falls]);
  useEffect(() => {
    first.current = false;
  }, []);

  return (
    <SidebarItem
      as="button"
      type="button"
      aria-label={NAME}
      aria-pressed={falls}
      data-snowfall-tab
      onClick={() => choice.turn(!falls)}
    >
      <SidebarItemTooltip tooltip={NAME}>
        {(triggerRef) => (
          <span ref={triggerRef} className={css.Tile}>
            <Crystal arrives={fresh} />
          </span>
        )}
      </SidebarItemTooltip>
    </SidebarItem>
  );
}
