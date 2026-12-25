import React from 'react';
import { useRailPins } from '../../../../hooks/useRailPins';
import { Section, Toggle } from '../../rows';
import { useRoomHere } from '../room';

/** Where a space stands for the account alone. */
export function MineRailPage() {
  const { room, who } = useRoomHere();
  const { pins, togglePin } = useRailPins(who.account);
  return (
    <Section title="When this account is collapsed">
      <Toggle
        title="Keep this space in the sidebar"
        value={pins.has(room.roomId)}
        onChange={() => togglePin(room.roomId)}
      />
    </Section>
  );
}
