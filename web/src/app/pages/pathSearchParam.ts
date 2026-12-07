import { _RoomSearchParams, HomeNewChatSearchParams } from './paths';

type SearchParamsGetter<T> = (searchParams: URLSearchParams) => T;

export const getRoomSearchParams: SearchParamsGetter<_RoomSearchParams> = (searchParams) => ({
  viaServers: searchParams.get('viaServers') ?? undefined,
  thread: searchParams.get('thread') ?? undefined,
});

export const getHomeNewChatSearchParams: SearchParamsGetter<HomeNewChatSearchParams> = (
  searchParams
) => ({
  userId: searchParams.get('userId') ?? undefined,
});
