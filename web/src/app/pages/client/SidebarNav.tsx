import React, { useLayoutEffect, useRef } from 'react';
import { Sidebar } from '../../components/sidebar';
import { SidebarScroll } from '../../components/sidebar/Sidebar.css';
import { AccountRail } from './sidebar/AccountRail';
import { ChristmasTab } from './sidebar/ChristmasTab';
import { RailTools } from './sidebar/RailTools';

// Each account's client brings a rail of its own: it goes on where the one
// before it was scrolled to.
let scrolledTo = 0;

export function SidebarNav() {
  const scrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrolledTo;
  }, []);
  return (
    <Sidebar>
      <RailTools />
      <div
        ref={scrollRef}
        className={SidebarScroll}
        data-testid="rail-scroll"
        onScroll={(evt) => {
          scrolledTo = evt.currentTarget.scrollTop;
        }}
      >
        <AccountRail scrollRef={scrollRef} />
      </div>
      <ChristmasTab />
    </Sidebar>
  );
}
