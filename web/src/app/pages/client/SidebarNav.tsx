import React, { RefObject, useLayoutEffect, useRef } from 'react';
import { Sidebar } from '../../components/sidebar';
import { SidebarScroll } from '../../components/sidebar/Sidebar.css';
import { AccountRail } from './sidebar/AccountRail';
import { ChristmasTab } from './sidebar/ChristmasTab';
import { RailTools } from './sidebar/RailTools';
import { RunsOnIfLast } from '../../styles/RunsOn.css';

// Each account's client brings a rail of its own: it goes on where the one
// before it was scrolled to.
let scrolledTo = 0;

/** How long a new rail may take to be as long as the one before it. */
const SETTLES_MS = 1000;
const BY_THE_USER = ['wheel', 'touchstart', 'pointerdown', 'keydown'];

/**
 * Opens the rail where the last one was. What still comes into it, or a focus
 * that goes there, does not move it either; the user does.
 */
const useSamePlace = (
  scrollRef: RefObject<HTMLElement | null>,
  contentRef: RefObject<HTMLElement | null>
) => {
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return undefined;
    const opensAt = scrolledTo;
    // The browser suites read where it is to stand.
    scroller.dataset.keptTop = `${opensAt}`;
    let settled = false;
    const settle = () => {
      settled = true;
    };
    // Both are told of a change before it is painted.
    const onChange = () => {
      if (settled) scrolledTo = scroller.scrollTop;
      else if (Math.abs(scroller.scrollTop - opensAt) >= 1) scroller.scrollTop = opensAt;
    };
    const sizes = new ResizeObserver(onChange);
    [scroller, content].forEach((one) => sizes.observe(one));
    const listening = new AbortController();
    const options = { signal: listening.signal, passive: true };
    scroller.addEventListener('scroll', onChange, options);
    BY_THE_USER.forEach((name) => scroller.addEventListener(name, settle, options));
    const timer = window.setTimeout(settle, SETTLES_MS);
    onChange();
    return () => {
      if (scroller.isConnected) scrolledTo = scroller.scrollTop;
      window.clearTimeout(timer);
      sizes.disconnect();
      listening.abort();
    };
  }, [scrollRef, contentRef]);
};

export function SidebarNav() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  useSamePlace(scrollRef, contentRef);
  return (
    <Sidebar>
      <RailTools />
      <div
        ref={scrollRef}
        className={`${SidebarScroll} ${RunsOnIfLast}`}
        data-testid="rail-scroll"
      >
        <div ref={contentRef}>
          <AccountRail scrollRef={scrollRef} />
        </div>
      </div>
      <ChristmasTab />
    </Sidebar>
  );
}
