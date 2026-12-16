import React, { ReactNode, createContext, useContext, useEffect, useState } from 'react';
import * as css from './AccountRail.css';

/**
 * What the items of an account's group on the rail need to know of it:
 * whether it is collapsed, and which of its spaces stay while it is.
 */
export type RailGroupState = {
  collapsed: boolean;
  /** The user toggled the group in this session: its items slide. */
  animate: boolean;
  /** The spaces the user pinned to stay while the group is collapsed. */
  pinned: ReadonlySet<string>;
  /**
   * The spaces that stay while the group is collapsed: the pinned ones,
   * those with a mention and the one open (`keptSpacesOf`).
   */
  kept: ReadonlySet<string>;
  /**
   * The folder spaces that have a stand-in tile: kept now or before, so
   * a stand-in slides out when its space is no longer kept.
   */
  standIns: ReadonlySet<string>;
  /** Pins or unpins a space; absent outside an account's group. */
  togglePin?: (spaceId: string) => void;
};

const RailGroupContext = createContext<RailGroupState>({
  collapsed: false,
  animate: false,
  pinned: new Set(),
  kept: new Set(),
  standIns: new Set(),
});

export const RailGroupProvider = RailGroupContext.Provider;
export const useRailGroup = () => useContext(RailGroupContext);

type RailSlotProps = {
  /** The space the slot holds: shown while collapsed if it is kept. */
  pin?: string;
  /**
   * A kept space of a folder, standing in for it while the group is
   * collapsed: shown only then.
   */
  standIn?: boolean;
  /** No room above it: the first item of a stack, or one with its own. */
  flush?: boolean;
  children: ReactNode;
};

/**
 * One item of an account's group on the rail, which slides shut when the
 * group is collapsed, unless it holds a kept space. Every item is always
 * there, shown or not, so collapsing and expanding never mount anything:
 * kept spaces stay put while the rest slides.
 */
export function RailSlot({ pin, standIn, flush, children }: RailSlotProps) {
  const { collapsed, animate, kept: keptSpaces } = useRailGroup();
  const kept = pin !== undefined && keptSpaces.has(pin);
  // A slot that comes once the group is on the screen (a stand-in for a
  // space with a new mention) is first drawn shut, then slides open.
  const [entered, setEntered] = useState(!animate);
  useEffect(() => {
    if (entered) return undefined;
    const frame = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(frame);
  }, [entered]);
  const shown = entered && (standIn ? collapsed && kept : !collapsed || kept);
  return (
    <div
      className={css.Slot}
      data-shown={shown}
      data-animate={animate}
      data-flush={flush}
      inert={!shown}
      aria-hidden={!shown || undefined}
    >
      <div className={css.SlotInner}>{children}</div>
    </div>
  );
}
