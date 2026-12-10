import React, { useLayoutEffect, useRef } from 'react';
import { Scroll } from 'folds';

import {
  Sidebar,
  SidebarContent,
  SidebarStackSeparator,
  SidebarStack,
} from '../../components/sidebar';
import { SettingsTab, SearchTab } from './sidebar';
import { MessageSearchTab } from './sidebar/MessageSearchTab';
import { AccountRail } from './sidebar/AccountRail';
import { UpdateTab } from './sidebar/UpdateTab';

/**
 * The rail: one group per signed-in account (its avatar, which opens its
 * Home, its spaces and its add button), Add Account, and below them, fixed,
 * the update tile when there is a new version, Search Messages, Find Rooms
 * and Settings.
 */
// Where the rail was scrolled to. The rail is mounted afresh with each
// account's client, and a switch of account must not move it.
let railScrollTop = 0;

/**
 * Keeps the rail where the user scrolled it across its remounts: the saved
 * place is put back before the first paint, and for a moment after it any
 * scrolling the user did not do (the content settling, focus moving into
 * the rail) is put back too, in the scroll and resize handlers, which run
 * before the paint. The place is recorded as the user scrolls and as the
 * rail goes.
 */
const useKeptRailScroll = (scrollRef: React.RefObject<HTMLDivElement | null>) => {
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return undefined;
    const target = railScrollTop;
    // For the browser suites: where this rail was put back to.
    scroll.dataset.keptTop = String(target);
    let holding = true;
    const apply = () => {
      if (holding && Math.abs(scroll.scrollTop - target) >= 1) scroll.scrollTop = target;
    };
    apply();
    const resize = new ResizeObserver(apply);
    resize.observe(scroll);
    Array.from(scroll.children).forEach((child) => resize.observe(child));
    // Every frame of the hold too: animation frames run before the paint.
    let frame = window.requestAnimationFrame(function hold() {
      apply();
      if (holding) frame = window.requestAnimationFrame(hold);
    });
    const release = () => {
      holding = false;
    };
    const onScroll = () => {
      if (holding) apply();
      else railScrollTop = scroll.scrollTop;
    };
    const timer = window.setTimeout(release, 1000);
    const userEvents = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    userEvents.forEach((name) => scroll.addEventListener(name, release, { passive: true }));
    scroll.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      // Where it is shown as it goes: the next rail opens there.
      if (scroll.isConnected) railScrollTop = scroll.scrollTop;
      window.clearTimeout(timer);
      window.cancelAnimationFrame(frame);
      resize.disconnect();
      userEvents.forEach((name) => scroll.removeEventListener(name, release));
      scroll.removeEventListener('scroll', onScroll);
    };
  }, [scrollRef]);
};

export function SidebarNav() {
  const scrollRef = useRef<HTMLDivElement>(null);
  useKeptRailScroll(scrollRef);

  return (
    <Sidebar>
      <SidebarContent
        scrollable={
          <Scroll ref={scrollRef} variant="Background" size="0" data-testid="rail-scroll">
            <AccountRail scrollRef={scrollRef} />
          </Scroll>
        }
        sticky={
          <>
            <SidebarStackSeparator />
            <SidebarStack>
              <UpdateTab />
              <MessageSearchTab />
              <SearchTab />
              <SettingsTab />
            </SidebarStack>
          </>
        }
      />
    </Sidebar>
  );
}
