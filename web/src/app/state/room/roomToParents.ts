import { atom } from 'jotai';
import { RoomToParents } from '../../../types/matrix/room';
import { mapParentWithChildren } from '../../utils/room';

export type RoomToParentsAction =
  | {
      type: 'INITIALIZE';
      roomToParents: RoomToParents;
    }
  | {
      type: 'PUT';
      parent: string;
      children: string[];
    }
  | {
      type: 'DELETE';
      roomId: string;
    };

const baseRoomToParents = atom<RoomToParents>(new Map());
export const roomToParentsAtom = atom<RoomToParents, [RoomToParentsAction], undefined>(
  (get) => get(baseRoomToParents),
  (get, set, action) => {
    if (action.type === 'INITIALIZE') {
      set(baseRoomToParents, action.roomToParents);
      return;
    }
    if (action.type === 'PUT') {
      const next: RoomToParents = new Map();
      get(baseRoomToParents).forEach((parents, child) => {
        next.set(child, new Set(parents));
      });
      mapParentWithChildren(next, action.parent, action.children);
      set(baseRoomToParents, next);
      return;
    }
    if (action.type === 'DELETE') {
      const next: RoomToParents = new Map();
      get(baseRoomToParents).forEach((parents, child) => {
        if (child === action.roomId) return;
        if (!parents.has(action.roomId)) {
          next.set(child, parents);
          return;
        }
        const remaining = new Set(parents);
        remaining.delete(action.roomId);
        if (remaining.size > 0) next.set(child, remaining);
      });
      set(baseRoomToParents, next);
    }
  }
);
