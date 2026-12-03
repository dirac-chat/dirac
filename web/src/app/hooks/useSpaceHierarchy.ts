import { useCallback, useEffect, useMemo, useRef } from 'react';
import { InfiniteData, QueryClient, useInfiniteQuery } from '@tanstack/react-query';
import { useAccount, useCommand, useStreamItems } from '../../backend/hooks';
import { BackendError } from '../../backend/client';
import { RoomSummary, SpaceNode } from '../../backend/protocol.gen';
import { MSpaceChildContent } from '../../types/matrix/room';
import { isRoomId } from '../utils/matrix';
import { SortFunc, byOrderKey, byTsOldToNew } from '../utils/sort';
import { ErrorCode } from '../cs-errorcode';

export type HierarchyItemSpace = {
  roomId: string;
  content: MSpaceChildContent;
  ts: number;
  space: true;
  parentId?: string;
};

export type HierarchyItemRoom = {
  roomId: string;
  content: MSpaceChildContent;
  ts: number;
  parentId: string;
};

export type HierarchyItem = HierarchyItemSpace | HierarchyItemRoom;

/** One room of a space's hierarchy, as the homeserver describes it. */
export type HierarchyRoom = {
  room_id: string;
  name?: string;
  topic?: string;
  avatar_url?: string;
  canonical_alias?: string;
  num_joined_members?: number;
  join_rule?: string;
  room_type?: string;
};

/** A joined room by its ID; `undefined` for one the account is not in. */
export type GetJoinedRoom = (roomId: string) => RoomSummary | undefined;

const hierarchyItemTs: SortFunc<HierarchyItem> = (a, b) => byTsOldToNew(a.ts, b.ts);
const hierarchyItemByOrder: SortFunc<HierarchyItem> = (a, b) =>
  byOrderKey(a.content.order, b.content.order);

/** What a space's `m.space.child` event says, as far as the lobby uses it. */
const childContent = (child: SpaceNode['children'][number]): MSpaceChildContent => {
  const content: MSpaceChildContent = { via: child.via };
  if (child.suggested) content.suggested = true;
  if (child.order !== undefined) content.order = child.order;
  return content;
};

const getHierarchySpaces = (
  rootSpaceId: string,
  spaces: ReadonlyMap<string, SpaceNode>,
  getRoom: GetJoinedRoom,
  spaceRooms: Set<string>
): HierarchyItemSpace[] => {
  const rootSpaceItem: HierarchyItemSpace = {
    roomId: rootSpaceId,
    content: { via: [] },
    ts: 0,
    space: true,
  };
  let spaceItems: HierarchyItemSpace[] = [];

  const findAndCollectHierarchySpaces = (spaceItem: HierarchyItemSpace) => {
    if (spaceItems.find((item) => item.roomId === spaceItem.roomId)) return;
    const space = getRoom(spaceItem.roomId);
    spaceItems.push(spaceItem);

    if (!space) return;
    spaces.get(spaceItem.roomId)?.children.forEach((child) => {
      const childId = child.roomId;
      if (!isRoomId(childId)) return;

      // Whether a child the account is not in is a space is only known from
      // the homeserver's description of it, which the lobby keeps in
      // `spaceRooms` as it loads.
      if (getRoom(childId)?.isSpace || spaceRooms.has(childId)) {
        const childItem: HierarchyItemSpace = {
          roomId: childId,
          content: childContent(child),
          ts: child.ts,
          space: true,
          parentId: spaceItem.roomId,
        };
        findAndCollectHierarchySpaces(childItem);
      }
    });
  };
  findAndCollectHierarchySpaces(rootSpaceItem);

  spaceItems = [
    rootSpaceItem,
    ...spaceItems
      .filter((item) => item.roomId !== rootSpaceId)
      .sort(hierarchyItemTs)
      .sort(hierarchyItemByOrder),
  ];

  return spaceItems;
};

export type SpaceHierarchy = {
  space: HierarchyItemSpace;
  rooms?: HierarchyItemRoom[];
};

/**
 * The lobby's layout of a space: the space and every space below it, each
 * with the rooms it lists, from the `m.space.child` events of the joined
 * spaces. A closed category lists no rooms.
 */
export const getSpaceHierarchy = (
  rootSpaceId: string,
  spaces: ReadonlyMap<string, SpaceNode>,
  spaceRooms: Set<string>,
  getRoom: GetJoinedRoom,
  closedCategory: (spaceId: string) => boolean
): SpaceHierarchy[] => {
  const spaceItems = getHierarchySpaces(rootSpaceId, spaces, getRoom, spaceRooms);

  return spaceItems.map((spaceItem) => {
    const space = getRoom(spaceItem.roomId);
    if (!space || closedCategory(spaceItem.roomId)) {
      return { space: spaceItem };
    }
    const childItems: HierarchyItemRoom[] = [];
    spaces.get(spaceItem.roomId)?.children.forEach((child) => {
      const childId = child.roomId;
      if (!isRoomId(childId)) return;
      if (getRoom(childId)?.isSpace || spaceRooms.has(childId)) return;

      childItems.push({
        roomId: childId,
        content: childContent(child),
        ts: child.ts,
        parentId: spaceItem.roomId,
      });
    });

    return {
      space: spaceItem,
      rooms: childItems.sort(hierarchyItemTs).sort(hierarchyItemByOrder),
    };
  });
};

export const useSpaceHierarchy = (
  spaceId: string,
  spaceRooms: Set<string>,
  getRoom: GetJoinedRoom,
  closedCategory: (spaceId: string) => boolean
): SpaceHierarchy[] => {
  const spaceNodes = useStreamItems('spaces', {}, useAccount());
  const spaces = useMemo(
    () => new Map(spaceNodes.map((node) => [node.roomId, node])),
    [spaceNodes]
  );

  return useMemo(
    () => getSpaceHierarchy(spaceId, spaces, spaceRooms, getRoom, closedCategory),
    [spaceId, spaces, spaceRooms, getRoom, closedCategory]
  );
};

type HierarchyPage = {
  rooms?: HierarchyRoom[];
  next_batch?: string;
};

// we will paginate until 5000 items
const PER_PAGE_COUNT = 100;
const MAX_AUTO_PAGE_COUNT = 50;
export type FetchSpaceHierarchyLevelData = {
  fetching: boolean;
  error: Error | null;
  rooms: Map<string, HierarchyRoom>;
};

type RawRequest = (
  method: 'raw.request',
  params: { method: string; path: string; query: [string, string][] }
) => Promise<unknown>;

/**
 * One page of one level of a space's hierarchy. A homeserver that does not
 * know the stable endpoint yet is asked at the one MSC2946 gave it first.
 */
export const requestHierarchyPage = async (
  command: RawRequest,
  roomId: string,
  from: string | undefined
): Promise<HierarchyPage> => {
  const query: [string, string][] = [
    ['limit', String(PER_PAGE_COUNT)],
    ['max_depth', '1'],
    ['suggested_only', 'false'],
  ];
  if (from) query.push(['from', from]);
  const at = (prefix: string) =>
    command('raw.request', {
      method: 'GET',
      path: `${prefix}/rooms/${encodeURIComponent(roomId)}/hierarchy`,
      query,
    }) as Promise<HierarchyPage | null>;
  const answer = await at('/_matrix/client/v1').catch((error) => {
    if (error instanceof BackendError && error.errcode === ErrorCode.M_UNRECOGNIZED) {
      return at('/_matrix/client/unstable/org.matrix.msc2946');
    }
    throw error;
  });
  return answer ?? {};
};

const hierarchyLevelKey = (account: string, roomId: string) => [account, roomId, 'hierarchy_level'];

/**
 * What the hierarchy answer the lobby shows says about one child of a space,
 * or `undefined` when it has no answer for it.
 */
export const hierarchyRoomShown = (
  queryClient: QueryClient,
  account: string,
  spaceId: string,
  roomId: string
): HierarchyRoom | undefined =>
  queryClient
    .getQueryData<InfiniteData<HierarchyPage>>(hierarchyLevelKey(account, spaceId))
    ?.pages.flatMap((page) => page.rooms ?? [])
    .find((room) => room.room_id === roomId);

/** One level of a space's hierarchy, as its homeserver describes it. */
export const useFetchSpaceHierarchyLevel = (
  roomId: string,
  enable: boolean
): FetchSpaceHierarchyLevelData => {
  const account = useAccount();
  const command = useCommand();
  const pageNoRef = useRef(0);

  const fetchLevel = useCallback(
    ({ pageParam }: { pageParam: string | undefined }): Promise<HierarchyPage> =>
      requestHierarchyPage(command, roomId, pageParam),
    [roomId, command]
  );

  const queryResponse = useInfiniteQuery({
    refetchOnMount: enable,
    queryKey: hierarchyLevelKey(account, roomId),
    initialPageParam: undefined as string | undefined,
    queryFn: fetchLevel,
    getNextPageParam: (result) => {
      if (result.next_batch) return result.next_batch;
      return undefined;
    },
    retry: 5,
    retryDelay: (failureCount, error) => {
      if (error instanceof BackendError && error.errcode === ErrorCode.M_LIMIT_EXCEEDED) {
        const delay = error.matrix?.retryAfterMs;
        if (typeof delay === 'number') {
          return delay;
        }
      }

      return 500 * failureCount;
    },
  });

  const { data, isLoading, isFetchingNextPage, error, fetchNextPage, hasNextPage } = queryResponse;

  useEffect(() => {
    if (
      hasNextPage &&
      pageNoRef.current <= MAX_AUTO_PAGE_COUNT &&
      !error &&
      data &&
      data.pages.length > 0
    ) {
      pageNoRef.current += 1;
      fetchNextPage();
    }
  }, [fetchNextPage, hasNextPage, data, error]);

  const rooms: Map<string, HierarchyRoom> = useMemo(() => {
    const roomsMap: Map<string, HierarchyRoom> = new Map();
    if (!data) return roomsMap;

    const rms = data.pages.flatMap((result) => result.rooms ?? []);
    rms.forEach((r) => {
      roomsMap.set(r.room_id, r);
    });

    return roomsMap;
  }, [data]);

  const fetching = isLoading || isFetchingNextPage;

  return {
    fetching,
    error,
    rooms,
  };
};
