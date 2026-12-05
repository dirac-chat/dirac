import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { BackendClient, Transport } from '../../backend/client';
import { AccountProvider, BackendProvider, useReadStreamValue } from '../../backend/hooks';
import { Replica } from '../../backend/replica';
import { useRooms } from './useRooms';

const replicaOf = () => {
  const transport: Transport = {
    send: () => undefined,
    onMessage: () => undefined,
    stage: async () => ({ id: 'file' }),
  };
  return new Replica(new BackendClient(transport), { schedule: () => undefined, linger: 0 });
};

// The providers' children are passed as `createElement` arguments.
type AccountProps = Parameters<typeof AccountProvider>[0];
type BackendProps = Parameters<typeof BackendProvider>[0];

const render = (replica: Replica, signIn: string | undefined, probe: () => null) =>
  renderToString(
    createElement(
      BackendProvider,
      { replica } as BackendProps,
      createElement(
        AccountProvider,
        { account: '@a:example.org', signIn } as AccountProps,
        createElement(probe)
      )
    )
  );

test("the account's rooms are the store its sign-in's room summaries come from", () => {
  const replica = replicaOf();
  let rooms: unknown;
  render(replica, 'sign-in-1', () => {
    rooms = useRooms();
    return null;
  });
  // What `useRoomSummary` and the room list read: one store, so a room the
  // summary shows as a direct chat is a direct chat to the navigation too.
  assert.equal(rooms, replica.store('rooms', {}, '@a:example.org', 'sign-in-1'));
});

test("a stream read once for the UI's account is its sign-in's", () => {
  const replica = replicaOf();
  let read: ReturnType<typeof useReadStreamValue> | undefined;
  render(replica, 'sign-in-1', () => {
    read = useReadStreamValue();
    return null;
  });
  read?.('room', { roomId: '!r:example.org' }, '@a:example.org', 0);
  const signed = replica.store('room', { roomId: '!r:example.org' }, '@a:example.org', 'sign-in-1');
  assert.equal(signed.refs, 1, "the read holds the sign-in's store");
});
