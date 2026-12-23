import React from 'react';
import { Addresses } from '../access/Addresses';
import { Messages } from '../access/Messages';
import { WhoCanJoin } from '../access/WhoCanJoin';
import { useRoomHere } from '../room';

/** Who gets into a room or a space, by which address, and what they can read there. */
export function AccessPage() {
  const { what } = useRoomHere();
  return (
    <>
      <WhoCanJoin />
      {what === 'room' && <Messages />}
      <Addresses />
    </>
  );
}
