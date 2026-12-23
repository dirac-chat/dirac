import { useLayoutEffect } from 'react';
import { atom, useSetAtom, useStore } from 'jotai';
import { useAccount, useReplica, useSignIn } from '../../../backend/hooks';
import { allInvitesAtom } from '../room-list/inviteList';
import { allRoomsAtom } from '../room-list/roomList';
import { compareRoomsEqual } from '../room-list/utils';
import { mDirectAtom } from '../mDirectList';
import { roomToUnreadAtom } from '../room/roomToUnread';
import { roomToParentsAtom } from '../room/roomToParents';
import { roomToParentsOf, roomToUnreadOf, sameRoomToParents, sameRoomToUnread } from '../rooms';
import { roomSettingsAtom } from '../roomSettings';
import { spaceSettingsAtom } from '../spaceSettings';
import { spaceInviteAtom } from '../spaceInvite';
import { createRoomModalAtom } from '../createRoomModal';
import { createSpaceModalAtom } from '../createSpaceModal';
import { createBoxAtom } from '../createBox';

/**
 * The requests that open a dialog for the account on the screen. They are
 * shared by every account's client, so a client that takes over from
 * another sign-in's clears them first.
 */
const retireAccountRequests = (store: ReturnType<typeof useStore>, account: string) => {
  store.set(roomSettingsAtom, undefined);
  store.set(spaceSettingsAtom, undefined);
  store.set(spaceInviteAtom, undefined);
  store.set(createRoomModalAtom, undefined);
  store.set(createSpaceModalAtom, undefined);
  // Asked for as the new one, it opens as that.
  if (store.get(createBoxAtom)?.account !== account) store.set(createBoxAtom, undefined);
};

const sameSet = (a: Set<string>, b: Set<string>): boolean =>
  a.size === b.size && Array.from(a).every((item) => b.has(item));

/**
 * The sign-in the room list atoms below hold the rooms of. They are shared
 * by every account's client, so a client that just mounted for another
 * account must not show them until they hold its own rooms.
 */
export const boundAtomsOwnerAtom = atom<string | undefined>(undefined);

export const atomsOwnerKey = (account: string, signIn: string | undefined): string =>
  `${account}\n${signIn ?? ''}`;

/**
 * Keeps the room list atoms equal to what the backend streams: which rooms
 * the account is in or invited to, which are direct chats, which space each
 * room belongs to, and what is unread. Each atom is written only when its
 * content changed, so lists that did not change do not re-render.
 */
export const useBindAtoms = () => {
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  const store = useStore();
  const setRooms = useSetAtom(allRoomsAtom);
  const setInvites = useSetAtom(allInvitesAtom);
  const setDirects = useSetAtom(mDirectAtom);
  const setRoomToParents = useSetAtom(roomToParentsAtom);
  const setRoomToUnread = useSetAtom(roomToUnreadAtom);
  const setOwner = useSetAtom(boundAtomsOwnerAtom);

  // Before the screen is painted: a client mounted for another account
  // re-renders with its own rooms before anyone sees the last account's.
  useLayoutEffect(() => {
    const rooms = replica.store('rooms', {}, account, signIn);
    const spaces = replica.store('spaces', {}, account, signIn);
    // Who is typing where is known from the moment the stream opens; it
    // stays open with the client so that the room list knows it at once.
    const typing = replica.store('typingRooms', {}, account, signIn);
    replica.retain(rooms);
    replica.retain(spaces);
    replica.retain(typing);

    const update = () => {
      const all = rooms.all();

      const joined = all.filter((room) => room.membership === 'joined').map((room) => room.roomId);
      if (!compareRoomsEqual(store.get(allRoomsAtom), joined)) {
        setRooms({ type: 'INITIALIZE', rooms: joined });
      }

      const invited = all
        .filter((room) => room.membership === 'invited')
        .map((room) => room.roomId);
      if (!compareRoomsEqual(store.get(allInvitesAtom), invited)) {
        setInvites({ type: 'INITIALIZE', rooms: invited });
      }

      const directs = new Set(all.filter((room) => room.isDirect).map((room) => room.roomId));
      if (!sameSet(store.get(mDirectAtom), directs)) {
        setDirects({ type: 'UPDATE', rooms: directs });
      }

      // Only spaces the account is in arrange its rooms.
      const roomToParents = roomToParentsOf(spaces.all());
      if (!sameRoomToParents(store.get(roomToParentsAtom), roomToParents)) {
        setRoomToParents({ type: 'INITIALIZE', roomToParents });
      }

      const roomToUnread = roomToUnreadOf(all, store.get(roomToParentsAtom));
      if (!sameRoomToUnread(store.get(roomToUnreadAtom), roomToUnread)) {
        setRoomToUnread({ type: 'SET', roomToUnread });
      }
    };

    // Another sign-in's client was on the screen: what it asked to open (a
    // settings or creation dialog) is closed, never opened as this one.
    const previous = store.get(boundAtomsOwnerAtom);
    const key = atomsOwnerKey(account, signIn);
    if (previous !== undefined && previous !== key) retireAccountRequests(store, account);
    update();
    setOwner(key);
    const stopRooms = rooms.subscribe(update);
    const stopSpaces = spaces.subscribe(update);
    return () => {
      stopRooms();
      stopSpaces();
      replica.release(rooms);
      replica.release(spaces);
      replica.release(typing);
    };
  }, [
    replica,
    account,
    signIn,
    store,
    setRooms,
    setInvites,
    setDirects,
    setRoomToParents,
    setRoomToUnread,
    setOwner,
  ]);
};
